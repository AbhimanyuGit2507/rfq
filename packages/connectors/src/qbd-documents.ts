import type { ErpDocument, ErpDocumentAnswer, ErpDocumentKind, ErpDocumentLine, ErpDocumentQuery } from '@cd/contracts';
import { ConductorClient } from './conductor-client.js';
import { subtract, trimZeros } from './exact-decimal.js';
import { ConnCtx, ErpConnectorError } from './interface.js';

interface Ref {
  id: string | null;
  fullName: string | null;
}

interface QbLine {
  item?: Ref | null;
  description?: string | null;
  quantity?: number | null;
  unitOfMeasure?: string | null;
  rate?: string | null;
  cost?: string | null;
  amount?: string | null;
  receivedQuantity?: number | null;
  unbilledQuantity?: number | null;
  quantityInvoiced?: number | null;
  isManuallyClosed?: boolean | null;
}

interface QbDocument {
  id: string;
  refNumber: string | null;
  transactionDate: string;
  customer?: Ref | null;
  vendor?: Ref | null;
  purchaseOrderNumber?: string | null;
  dueDate?: string | null;
  expectedDate?: string | null;
  shippingDate?: string | null;
  subtotal?: string | null;
  salesTaxTotal?: string | null;
  totalAmount?: string | null;
  amountDue?: string | null;
  creditAmount?: string | null;
  balanceRemaining?: string | null;
  creditRemaining?: string | null;
  openAmount?: string | null;
  isPaid?: boolean | null;
  isPending?: boolean | null;
  isManuallyClosed?: boolean | null;
  isFullyReceived?: boolean | null;
  isFullyInvoiced?: boolean | null;
  currency?: Ref | null;
  exchangeRate?: number | null;
  linkedTransactions?: Array<{ id: string; transactionType: string; linkType: string | null; amount: string | null }> | null;
  lines?: QbLine[];
  lineGroups?: Array<{ lines?: QbLine[] }>;
  itemLines?: QbLine[];
  itemGroupLines?: Array<{ itemLines?: QbLine[] }>;
  expenseLines?: Array<{ account?: Ref | null; memo?: string | null; amount?: string | null }>;
}

const LIST: Record<ErpDocumentKind, string> = {
  INVOICE: 'invoices',
  CREDIT_MEMO: 'credit-memos',
  BILL: 'bills',
  VENDOR_CREDIT: 'vendor-credits',
  PURCHASE_ORDER: 'purchase-orders',
  SALES_ORDER: 'sales-orders',
};
const LINKED: Record<string, ErpDocumentKind> = {
  invoice: 'INVOICE',
  credit_memo: 'CREDIT_MEMO',
  bill: 'BILL',
  vendor_credit: 'VENDOR_CREDIT',
  purchase_order: 'PURCHASE_ORDER',
  sales_order: 'SALES_ORDER',
};
const IDS_PER_REQUEST = 50;

const add = (a: string, b: string) => subtract(a, trimZeros(b).startsWith('-') ? trimZeros(b).slice(1) : `-${trimZeros(b)}`);
const text = (n: number | null | undefined) => (n === null || n === undefined ? null : trimZeros(n.toFixed(6)));
const clean = (v: string | null | undefined) => (v ? trimZeros(v) : null);

export async function readQbDocuments(client: ConductorClient, ctx: ConnCtx, query: ErpDocumentQuery): Promise<ErpDocumentAnswer> {
  const path = LIST[query.kind];
  const whole = { includeLineItems: 'true', includeLinkedTransactions: 'true' };
  const list = (more: Record<string, string | string[]>) => client.listAll<QbDocument>(ctx, path, { ...whole, ...more });

  const gone: string[] = [];
  let rows: QbDocument[] = [];
  if ('ids' in query) {
    // One id that is not there any more makes QuickBooks refuse the whole list, so a refused list is halved.
    const byId = async (ids: string[]): Promise<QbDocument[]> => {
      try {
        return await list({ ids });
      } catch (err) {
        if (!(err instanceof ErpConnectorError) || err.code !== 'QBD_REQUEST_ERROR') throw err;
        if (ids.length === 1) {
          gone.push(ids[0]!);
          return [];
        }
        const half = Math.ceil(ids.length / 2);
        return [...(await byId(ids.slice(0, half))), ...(await byId(ids.slice(half)))];
      }
    };
    for (let i = 0; i < query.ids.length; i += IDS_PER_REQUEST) rows.push(...(await byId(query.ids.slice(i, i + IDS_PER_REQUEST))));
  } else if ('changedSince' in query) {
    rows = await list({ updatedAfter: query.changedSince });
  } else {
    rows = await list({ transactionDateFrom: query.from, transactionDateTo: query.to });
  }
  // What is sold and paid at the counter is a sales receipt. Nothing on it is open, so none is ever looked up again.
  if (query.kind === 'INVOICE' && !('ids' in query)) {
    const receipts = await client.listAll<QbDocument>(ctx, 'sales-receipts', {
      includeLineItems: 'true',
      ...('changedSince' in query ? { updatedAfter: query.changedSince } : { transactionDateFrom: query.from, transactionDateTo: query.to }),
    });
    rows = [...rows, ...receipts.map((r) => ({ ...r, isPaid: true }))];
  }
  // A pending invoice or bill is a note that counts nowhere in QuickBooks yet.
  const valid = rows.filter((r) => !r.isPending);
  return { documents: valid.map((r) => toDocument(query.kind, r)), removed: [...gone, ...rows.filter((r) => r.isPending).map((r) => r.id)] };
}

function toDocument(kind: ErpDocumentKind, d: QbDocument): ErpDocument {
  const party = d.vendor ?? d.customer ?? null;
  const total = clean(
    kind === 'INVOICE' ? add(d.subtotal ?? '0', d.salesTaxTotal ?? '0') : kind === 'BILL' ? d.amountDue : kind === 'VENDOR_CREDIT' ? d.creditAmount : d.totalAmount,
  ) ?? '0';
  const open = openAmount(kind, d, total);
  const isOrder = kind === 'PURCHASE_ORDER' || kind === 'SALES_ORDER';
  const isDone = d.isManuallyClosed || (kind === 'PURCHASE_ORDER' ? d.isFullyReceived : d.isFullyInvoiced);
  return {
    kind,
    erpDocumentId: d.id,
    partyId: party?.id ?? null,
    partyName: party?.fullName ?? null,
    // A name cannot have a colon in QuickBooks: it is what stands between a customer and its job.
    ...(d.customer?.fullName?.includes(':') ? { jobOf: d.customer.fullName.split(':')[0]! } : {}),
    number: d.refNumber || null,
    theirNumber: (d.vendor ? d.refNumber : d.purchaseOrderNumber) || null,
    date: d.transactionDate.slice(0, 10),
    dueDate: isOrder ? null : (d.dueDate?.slice(0, 10) ?? null),
    expectedDate: (kind === 'PURCHASE_ORDER' ? d.expectedDate : kind === 'SALES_ORDER' ? d.shippingDate : null)?.slice(0, 10) ?? null,
    total,
    openAmount: isOrder ? null : open,
    isOpen: isOrder ? !isDone : Number(open) > 0,
    foreignCurrency: d.exchangeRate && d.exchangeRate !== 1 ? (d.currency?.fullName ?? 'another currency') : null,
    links: (d.linkedTransactions ?? []).flatMap((l) => (LINKED[l.transactionType] ? [`${LINKED[l.transactionType]}:${l.id}`] : [])),
    lines: [
      ...[...(d.lines ?? []), ...(d.itemLines ?? []), ...[...(d.lineGroups ?? []), ...(d.itemGroupLines ?? [])].flatMap((g) => ('lines' in g ? g.lines : (g as { itemLines?: QbLine[] }).itemLines) ?? [])]
        .map((l) => toLine(kind, l)),
      ...(d.expenseLines ?? []).map((l) => ({ erpItemId: null, description: l.memo || l.account?.fullName || null, qty: null, uom: null, unitPrice: null, amount: clean(l.amount) })),
    ],
  };
}

/** Conductor warns that a bill's own open amount can be missing, or be what is owed to the supplier in all. */
function openAmount(kind: ErpDocumentKind, d: QbDocument, total: string): string {
  if (d.isPaid) return '0';
  if (kind === 'INVOICE') return clean(d.balanceRemaining) ?? total;
  if (kind === 'CREDIT_MEMO') return clean(d.creditRemaining) ?? '0';
  if (kind === 'VENDOR_CREDIT') return clean(d.openAmount) ?? '0';
  return (d.linkedTransactions ?? []).reduce((left, l) => (l.linkType === 'amount' && l.amount ? add(left, l.amount) : left), total);
}

function toLine(kind: ErpDocumentKind, l: QbLine): ErpDocumentLine {
  const amount = clean(l.amount);
  const price = clean(l.rate ?? l.cost);
  const written = l.quantity ?? null;
  // Nothing more is coming on a line someone closed.
  const ordered = kind === 'PURCHASE_ORDER' && l.isManuallyClosed ? (l.receivedQuantity ?? 0) : written;
  return {
    erpItemId: l.item?.id ?? null,
    description: l.description || l.item?.fullName || null,
    qty: text(ordered),
    uom: l.unitOfMeasure || null,
    unitPrice: price ?? (written && amount ? trimZeros((Number(amount) / written).toFixed(6)) : null),
    amount,
    ...(kind === 'PURCHASE_ORDER'
      ? { qtyReceived: text(l.receivedQuantity), qtyBilled: written === null || typeof l.unbilledQuantity !== 'number' ? null : text(written - l.unbilledQuantity) }
      : {}),
    ...(kind === 'SALES_ORDER' ? { qtyBilled: text(l.quantityInvoiced) } : {}),
  };
}
