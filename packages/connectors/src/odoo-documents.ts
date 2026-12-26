import type { ErpDocument, ErpDocumentAnswer, ErpDocumentKind, ErpDocumentLine, ErpDocumentQuery } from '@cd/contracts';
import { trimZeros } from './exact-decimal.js';
import { ErpConnectorError } from './interface.js';
import { OdooClient, OdooDomain } from './odoo-client.js';

type Ref = [number, string] | false;
type Row = { id: number; [field: string]: unknown };

const PAGE = 200;

interface Source {
  model: 'account.move' | 'purchase.order' | 'sale.order';
  /** Only for account.move, which holds invoices, bills and credits. */
  type?: string;
  lineModel: string;
  parent: 'move_id' | 'order_id';
  date: 'invoice_date' | 'date_order';
  app: string;
}

const SOURCE: Record<ErpDocumentKind, Source> = {
  INVOICE: { model: 'account.move', type: 'out_invoice', lineModel: 'account.move.line', parent: 'move_id', date: 'invoice_date', app: 'invoices' },
  CREDIT_MEMO: { model: 'account.move', type: 'out_refund', lineModel: 'account.move.line', parent: 'move_id', date: 'invoice_date', app: 'credit notes' },
  BILL: { model: 'account.move', type: 'in_invoice', lineModel: 'account.move.line', parent: 'move_id', date: 'invoice_date', app: 'supplier bills' },
  VENDOR_CREDIT: { model: 'account.move', type: 'in_refund', lineModel: 'account.move.line', parent: 'move_id', date: 'invoice_date', app: 'supplier credits' },
  PURCHASE_ORDER: { model: 'purchase.order', lineModel: 'purchase.order.line', parent: 'order_id', date: 'date_order', app: 'purchase orders' },
  SALES_ORDER: { model: 'sale.order', lineModel: 'sale.order.line', parent: 'order_id', date: 'date_order', app: 'sales orders' },
};

const HEADER = [
  'name', 'ref', 'partner_ref', 'client_order_ref', 'partner_id', 'commercial_partner_id', 'invoice_date', 'invoice_date_due', 'date_order', 'date_planned',
  'commitment_date', 'amount_total', 'amount_residual', 'state', 'currency_id', 'company_id', 'reversed_entry_id',
];
const LINE = [
  'product_id', 'name', 'quantity', 'product_qty', 'product_uom_qty', 'product_uom_id', 'product_uom', 'price_subtotal', 'display_type', 'purchase_line_id',
  'qty_received', 'qty_invoiced', 'qty_delivered', 'qty_received_method', 'is_downpayment',
];

const decimal = (n: number) => trimZeros(n.toFixed(6));
const num = (row: Row, ...fields: string[]) => {
  for (const f of fields) if (typeof row[f] === 'number') return row[f] as number;
  return null;
};
const ref = (row: Row, ...fields: string[]) => {
  for (const f of fields) if (row[f]) return row[f] as Exclude<Ref, false>;
  return null;
};
const day = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 10) : null);
const some = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** Everything a document needs that is the same for all of them: units, currencies and which order a line is from. */
async function lookUp(odoo: OdooClient, lines: Row[], heads: Row[]) {
  const products = [...new Set(lines.flatMap((l) => ref(l, 'product_id')?.[0] ?? []))];
  const orderLines = [...new Set(lines.flatMap((l) => ref(l, 'purchase_line_id')?.[0] ?? []))];
  const companies = [...new Set(heads.flatMap((h) => ref(h, 'company_id')?.[0] ?? []))];
  const people = [...new Set(heads.flatMap((h) => (h.commercial_partner_id ? [] : (ref(h, 'partner_id')?.[0] ?? []))))];
  const context = { active_test: false };
  const [items, units, orders, own, companiesOf] = await Promise.all([
    odoo.search<{ id: number; uom_id: Ref }>('product.product', [['id', 'in', products]], ['uom_id'], { context }),
    odoo.known('uom.uom', ['factor', 'category_id']).then((fields) => odoo.search<{ id: number; factor: number; category_id?: Ref }>('uom.uom', [], fields, { context })),
    orderLines.length > 0 ? odoo.search<{ id: number; order_id: Ref }>('purchase.order.line', [['id', 'in', orderLines]], ['order_id']) : [],
    odoo.search<{ id: number; currency_id: Ref }>('res.company', [['id', 'in', companies]], ['currency_id']),
    people.length > 0 ? odoo.search<{ id: number; commercial_partner_id: Ref }>('res.partner', [['id', 'in', people]], ['commercial_partner_id'], { context }) : [],
  ]);
  const unit = new Map(units.map((u) => [u.id, u]));
  const itemUnit = new Map(items.map((p) => [p.id, p.uom_id ? p.uom_id[0] : 0]));
  const orderOf = new Map(orders.map((l) => [l.id, l.order_id ? l.order_id[0] : 0]));
  const companyOf = new Map(companiesOf.map((p) => [p.id, p.commercial_partner_id]));
  const homeOf = new Map(own.map((c) => [c.id, c.currency_id ? c.currency_id[0] : 0]));
  return {
    /** How many of the item's own unit one of the line's unit is. Until version 18 a factor counted the other way. */
    size(line: Row): string | null {
      const product = ref(line, 'product_id');
      const used = ref(line, 'product_uom_id', 'product_uom');
      const from = used && unit.get(used[0]);
      const base = product && unit.get(itemUnit.get(product[0]) ?? 0);
      if (!from || !base || !from.factor || !base.factor) return null;
      if (from.id === base.id) return '1';
      if ('category_id' in base && (from.category_id || [0])[0] !== (base.category_id || [0])[0]) return null;
      return decimal('category_id' in base ? base.factor / from.factor : from.factor / base.factor);
    },
    /** The company, when an order names a person there. */
    party(head: Row): Exclude<Ref, false> | null {
      const named = ref(head, 'partner_id');
      return ref(head, 'commercial_partner_id') ?? ((named && companyOf.get(named[0])) || named);
    },
    orderOf: (line: Row) => orderOf.get(ref(line, 'purchase_line_id')?.[0] ?? 0),
    foreign(head: Row): string | null {
      const used = ref(head, 'currency_id');
      const home = homeOf.get(ref(head, 'company_id')?.[0] ?? 0);
      return used && home && used[0] !== home ? used[1] : null;
    },
  };
}

/** Invoices, bills and orders. Drafts and cancelled ones are not documents yet, or not any more. */
export async function readOdooDocuments(odoo: OdooClient, query: ErpDocumentQuery, odooTime: (iso: string) => string): Promise<ErpDocumentAnswer> {
  const s = SOURCE[query.kind];
  try {
    const wanted: OdooDomain = s.type ? [['move_type', '=', s.type]] : [];
    const asked = 'ids' in query ? query.ids.map((id) => odoo.recordId(id)).filter((id) => id > 0) : [];
    if ('ids' in query) wanted.push(['id', 'in', asked]);
    else if ('changedSince' in query) wanted.push(['write_date', '>=', odooTime(query.changedSince)]);
    else wanted.push([s.date, '>=', query.from], [s.date, '<=', s.model === 'account.move' ? query.to : `${query.to} 23:59:59`]);

    const fields = await odoo.known(s.model, HEADER);
    const lineFields = [s.parent, ...(await odoo.known(s.lineModel, LINE))];
    const documents: ErpDocument[] = [];
    const removed: string[] = [];
    const seen = new Set<number>();
    for (let after = 0; ; ) {
      const heads = await odoo.search<Row>(s.model, [['id', '>', after], ...wanted], fields, { limit: PAGE, order: 'id' });
      const valid = heads.filter((h) => (s.model === 'account.move' ? h.state === 'posted' : h.state === 'purchase' || h.state === 'sale' || h.state === 'done') && day(h[s.date]));
      const real = new Set(valid.map((h) => h.id));
      for (const h of heads) {
        seen.add(h.id);
        if (!real.has(h.id)) removed.push(odoo.appId(h.id));
      }
      if (valid.length === 0) {
        if (heads.length < PAGE) break;
        after = heads.at(-1)!.id;
        continue;
      }
      const lines = await odoo.search<Row>(s.lineModel, [[s.parent, 'in', [...real]]], lineFields, { order: 'id' });
      const about = await lookUp(odoo, lines, valid);
      const linesOf = new Map<number, Row[]>();
      for (const l of lines) {
        // Headings, notes, taxes and the payment line are lines too.
        if (l.display_type && l.display_type !== 'product') continue;
        const parent = ref(l, s.parent)?.[0] ?? 0;
        linesOf.set(parent, [...(linesOf.get(parent) ?? []), l]);
      }
      for (const h of valid) documents.push(toDocument(odoo, query.kind, s, h, linesOf.get(h.id) ?? [], about));
      if (heads.length < PAGE) break;
      after = heads.at(-1)!.id;
    }
    if ('ids' in query) removed.push(...query.ids.filter((id) => !seen.has(odoo.recordId(id))));
    return { documents, removed };
  } catch (err) {
    if (err instanceof ErpConnectorError && err.errorClass === 'USER_FIXABLE' && err.code === 'ODOO_REFUSED') {
      throw new ErpConnectorError('USER_FIXABLE', 'DOCUMENTS_UNAVAILABLE', `This Odoo user cannot see ${s.app}, or this Odoo does not have them`);
    }
    throw err;
  }
}

function toDocument(odoo: OdooClient, kind: ErpDocumentKind, s: Source, h: Row, rows: Row[], about: Awaited<ReturnType<typeof lookUp>>): ErpDocument {
  const party = about.party(h);
  const lines = rows.map((l) => toLine(odoo, kind, l, about.size(l)));
  const open = s.model === 'account.move' ? Math.abs(num(h, 'amount_residual') ?? 0) : null;
  const short = (l: ErpDocumentLine, done: string | null | undefined) => typeof done === 'string' && Number(done) < Number(l.qty ?? 0) - 1e-6;
  const orders = [...new Set(rows.flatMap((l) => about.orderOf(l) || []))];
  const reversed = ref(h, 'reversed_entry_id');
  return {
    kind,
    erpDocumentId: odoo.appId(h.id),
    partyId: party ? odoo.appId(party[0]) : null,
    partyName: party?.[1] ?? null,
    number: some(h.name),
    theirNumber: some(h.ref) ?? some(h.partner_ref) ?? some(h.client_order_ref),
    date: day(h[s.date])!,
    dueDate: day(h.invoice_date_due),
    expectedDate: day(h.date_planned) ?? day(h.commitment_date),
    total: decimal(Math.abs(num(h, 'amount_total') ?? 0)),
    openAmount: open === null ? null : decimal(open),
    isOpen: open === null
      ? lines.some((l) => (kind === 'PURCHASE_ORDER' ? short(l, l.qtyReceived) : short(l, l.qtyDelivered) || short(l, l.qtyBilled)))
      : open > 0,
    foreignCurrency: about.foreign(h),
    links: [
      ...orders.map((id) => `PURCHASE_ORDER:${odoo.appId(id)}`),
      ...(reversed ? [`${kind === 'VENDOR_CREDIT' ? 'BILL' : 'INVOICE'}:${odoo.appId(reversed[0])}`] : []),
    ],
    lines,
  };
}

function toLine(odoo: OdooClient, kind: ErpDocumentKind, l: Row, unitSize: string | null): ErpDocumentLine {
  const product = ref(l, 'product_id');
  const qty = num(l, 'quantity', 'product_qty', 'product_uom_qty');
  const amount = num(l, 'price_subtotal');
  const count = (v: number | null) => (v === null ? null : decimal(v));
  return {
    erpItemId: product ? odoo.appId(product[0]) : null,
    description: some(l.name),
    qty: count(qty),
    uom: ref(l, 'product_uom_id', 'product_uom')?.[1] ?? null,
    unitSize,
    // Without tax and with the discount taken off, which the price on the line is not always.
    unitPrice: qty && amount !== null ? decimal(amount / qty) : null,
    amount: count(amount),
    ...(kind === 'PURCHASE_ORDER' ? { qtyReceived: l.qty_received_method === false ? null : count(num(l, 'qty_received')), qtyBilled: count(num(l, 'qty_invoiced')) } : {}),
    ...(kind === 'SALES_ORDER' ? { qtyDelivered: l.is_downpayment ? null : count(num(l, 'qty_delivered')), qtyBilled: count(num(l, 'qty_invoiced')) } : {}),
  };
}
