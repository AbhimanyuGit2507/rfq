import type { Distributor, DistributorItem, PriceRule } from '@cd/eval';

const HOST = 'api.conductor.is';
const BASE = '/v1/quickbooks-desktop/';
const PAGE = 150;

type Row = Record<string, any>;
interface Answer {
  status: number;
  body: unknown;
}
const ok = (body: unknown): Answer => ({ status: 200, body });
const refused = (message: string, code = 'QBD_REQUEST_ERROR', type = 'INTEGRATION_ERROR', status = 400): Answer => ({
  status,
  body: { error: { message, userFacingMessage: message, type, code, httpStatusCode: status } },
});

/** QuickBooks price levels know no quantities, so what the company charges there is the price for one. */
export function withoutQuantities(d: Distributor): Distributor {
  const priceLists = Object.fromEntries(
    Object.entries(d.priceLists)
      .map(([name, rules]): [string, PriceRule[]] => [name, rules.filter((r) => r.minQty === 1)])
      .filter(([, rules]) => rules.length > 0),
  );
  return { ...d, priceLists, customers: d.customers.map((c) => ({ ...c, priceList: c.priceList && priceLists[c.priceList] ? c.priceList : null })) };
}

/**
 * Stands in for QuickBooks Desktop behind Conductor, holding a made-up distributor. It is NOT QuickBooks: it keeps to
 * the rules Conductor publishes (https://docs.conductor.is/api-ref/openapi.md), and cannot show what a real company
 * file does beyond those. It takes over `fetch` for Conductor's address and lets everything else through.
 */
export class PretendQuickBooks {
  /** Nothing gets through to QuickBooks. */
  down = false;
  /** Someone withdrew the key at Conductor. */
  revoked = false;
  /** The next document is saved and the answer is lost. */
  loseNextAnswer = false;
  /** Most requests that were ever open at once. A company file takes one at a time. */
  mostAtOnce = 0;
  /** Every request with its answer, to hold against the published specification. */
  readonly log: Array<{ method: string; path: string; query: [string, string][]; body?: unknown; status: number; answer: any }> = [];
  readonly documents: Record<'estimates' | 'sales-orders', Row[]> = { estimates: [], 'sales-orders': [] };
  readonly lists: Record<string, Row[]>;

  private open = 0;
  private readonly cursors = new Map<string, Row[]>();
  private readonly realFetch = globalThis.fetch;

  constructor(d: Distributor) {
    const setName = (i: DistributorItem) => (i.pack ? `${i.unit} by ${i.pack.name.toLowerCase()} of ${i.pack.holds}` : i.unit);
    const abbreviation: Record<string, string> = { Each: 'ea', Foot: 'ft', Pair: 'pr', Box: 'bx', Roll: 'rl', Dozen: 'dz' };
    const used = new Map(d.items.map((i) => [setName(i), i]));
    const sets = [
      // A company file gathers sets that nothing uses any more, and lists them all.
      ...Array.from({ length: 170 }, (_, i) => ({ name: `Bin ${i}`, isActive: false, unit: 'Each', pack: { name: 'Bin', holds: i + 2 } })),
      ...[...used].map(([name, i]) => ({ name, isActive: true, unit: i.unit, pack: i.pack })),
    ].map((s, i) => ({
      id: `UOM-${i}`, objectType: 'qbd_unit_of_measure_set', name: s.name, isActive: s.isActive, baseUnit: { name: s.unit, abbreviation: abbreviation[s.unit] },
      relatedUnits: s.pack ? [{ name: s.pack.name, abbreviation: abbreviation[s.pack.name] ?? 'bn', conversionRatio: String(s.pack.holds) }] : [],
    }));
    const setRef = new Map(sets.map((s) => [s.name, { id: s.id, fullName: s.name }]));
    const idOf = new Map(d.items.map((i, k) => [i.sku, `8000${k.toString(16).toUpperCase()}-1700000000`]));
    const shared = (i: DistributorItem) => ({
      id: idOf.get(i.sku), name: i.sku, fullName: `${i.category}:${i.sku}`, sku: null, isActive: i.active, unitOfMeasureSet: setRef.get(setName(i)),
    });
    const isStocked = (i: DistributorItem) => i.category !== 'Electrical';
    const levels = Object.entries(d.priceLists).map(([name, rules], k) => {
      const every = rules.find((r) => !r.sku && !r.category);
      const perItem = d.items.flatMap((i) => {
        const rule = rules.find((r) => r.sku === i.sku) ?? rules.find((r) => r.category === i.category);
        if (every || !rule) return [];
        return [{ item: { id: idOf.get(i.sku), fullName: shared(i).fullName }, customPrice: rule.fixed ?? null, customPricePercent: rule.fixed ? null : `-${rule.percentOff}.0` }];
      });
      return {
        id: `PL-${k}`, objectType: 'qbd_price_level', name, isActive: true, priceLevelType: every ? 'fixed_percentage' : 'per_item',
        fixedPercentage: every ? `-${every.percentOff}.0` : null, perItemPriceLevels: perItem,
      };
    });
    this.lists = {
      'inventory-items': d.items.filter(isStocked).map((i, k) => ({
        // Some of what is on the shelf is promised to someone.
        ...shared(i), objectType: 'qbd_inventory_item', salesDescription: i.name, salesPrice: i.listPrice, purchaseCost: i.cost, averageCost: i.cost, quantityOnHand: i.stock + (k % 50), quantityOnSalesOrder: k % 50,
      })),
      'inventory-assembly-items': [],
      'non-inventory-items': d.items.filter((i) => !isStocked(i)).map((i) => ({
        ...shared(i), objectType: 'qbd_non_inventory_item', salesOrPurchaseDetails: null, salesAndPurchaseDetails: { salesDescription: i.name, salesPrice: i.listPrice, purchaseCost: i.cost },
      })),
      'service-items': [{ id: 'SVC-1', objectType: 'qbd_service_item', name: 'Cutting', fullName: 'Cutting', isActive: true, unitOfMeasureSet: null, salesOrPurchaseDetails: { description: 'Cutting', price: '15.00' }, salesAndPurchaseDetails: null }],
      'other-charge-items': [{ id: 'CHG-1', objectType: 'qbd_other_charge_item', name: 'Freight', fullName: 'Freight', isActive: true, salesOrPurchaseDetails: { description: 'Freight', price: '0.00' }, salesAndPurchaseDetails: null }],
      'unit-of-measure-sets': sets,
      'price-levels': levels,
      customers: d.customers.map((c, k) => {
        const level = levels.find((l) => l.name === c.priceList);
        return {
          id: `CUS-${k}`, objectType: 'qbd_customer', name: c.name, fullName: c.name, email: c.contacts[0]!.email, balance: '0.00', totalBalance: '0.00', creditLimit: null,
          priceLevel: level ? { id: level.id, fullName: level.name } : null, terms: c.terms ? { id: 'T-1', fullName: c.terms } : null, isActive: c.active,
        };
      }),
    };
  }

  static stockOf(i: DistributorItem): number | null {
    return i.category === 'Electrical' ? null : i.stock;
  }

  install(): void {
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== HOST) return this.realFetch(input, init);
      this.open++;
      this.mostAtOnce = Math.max(this.mostAtOnce, this.open);
      try {
        await new Promise((r) => setTimeout(r, 5));
        const path = url.pathname.slice(BASE.length);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const { status, body: answer } = this.down
          ? refused('We could not reach the QuickBooks Web Connector.', 'INTEGRATION_CONNECTION_NOT_ACTIVE', 'INTEGRATION_CONNECTION_ERROR', 502)
          : this.revoked
            ? refused('Your secret key is not valid any more.', 'INVALID_API_KEY', 'AUTHENTICATION_ERROR', 401)
            : this.answer(method, path, url.searchParams, body);
        this.log.push({ method, path, query: [...url.searchParams], body, status, answer });
        if (method === 'POST' && this.loseNextAnswer) {
          this.loseNextAnswer = false;
          throw new TypeError('fetch failed');
        }
        return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
      } finally {
        this.open--;
      }
    };
  }

  uninstall(): void {
    globalThis.fetch = this.realFetch;
  }

  /** Enters a trading history as the company file would hold it. Everything counts as changed on `changed`. */
  trade(d: Distributor, h: TradingHistory, changed = '2020-01-01T00:00:00Z'): void {
    const listed = Object.values(this.lists).flat();
    const itemOf = new Map(d.items.map((i) => [i.sku, { def: i, row: listed.find((r) => r.name === i.sku && r.unitOfMeasureSet) }]));
    const partyOf = new Map([
      ...d.customers.map((c, k) => [c.number, { id: `CUS-${k}`, fullName: c.name }] as const),
      ...h.vendors.map((v) => [v.number, { id: `VEN-${v.number}`, fullName: v.name }] as const),
    ]);
    const paths = { INVOICE: 'invoices', CREDIT_MEMO: 'credit-memos', BILL: 'bills', VENDOR_CREDIT: 'vendor-credits', PURCHASE_ORDER: 'purchase-orders', SALES_ORDER: 'sales-orders' } as const;
    for (const list of [...Object.values(paths), 'sales-receipts']) this.lists[list] ??= [];
    const linked = new Set(h.documents.flatMap((doc) => [...(doc.links.length > 0 ? [doc.id] : []), ...doc.links]));
    for (const [k, doc] of h.documents.entries()) {
      const total = doc.lines.reduce((sum, l) => sum + Math.round(l.amount * 100), 0) / 100;
      const buys = doc.kind === 'BILL' || doc.kind === 'VENDOR_CREDIT' || doc.kind === 'PURCHASE_ORDER';
      const lines = doc.lines.map((l) => {
        const { def, row } = itemOf.get(l.sku)!;
        const money = { [doc.kind === 'BILL' || doc.kind === 'VENDOR_CREDIT' ? 'cost' : 'rate']: String(l.price), amount: l.amount.toFixed(2) };
        return {
          item: { id: row.id, fullName: row.fullName }, description: def.name, quantity: l.qty, unitOfMeasure: l.inPacks ? def.pack!.name : l.qty % 2 ? def.unit : null, ...money,
          ...(doc.kind === 'PURCHASE_ORDER' ? { receivedQuantity: l.received ?? 0, unbilledQuantity: l.qty - (l.billed ?? 0) } : {}),
          ...(doc.kind === 'SALES_ORDER' ? { quantityInvoiced: l.billed ?? 0 } : {}),
        };
      });
      const party = partyOf.get(doc.party)!;
      const open = (doc.paid ? 0 : total).toFixed(2);
      if (doc.kind === 'INVOICE' && doc.paid && !linked.has(doc.id) && k % 9 === 0) {
        // Paid at the counter, so there never was an invoice.
        this.lists['sales-receipts']!.push({
          id: doc.id, updatedAt: changed, transactionDate: doc.date, refNumber: doc.number, customer: party, isPending: false, currency: null, exchangeRate: null, dueDate: doc.date,
          subtotal: total.toFixed(2), salesTaxTotal: '0.00', totalAmount: total.toFixed(2), lines, lineGroups: [],
        });
        continue;
      }
      this.lists[paths[doc.kind]]!.push({
        id: doc.id, updatedAt: changed, transactionDate: doc.date, refNumber: buys && doc.theirNumber ? doc.theirNumber : doc.number, [buys ? 'vendor' : 'customer']: party, isPending: false, currency: null, exchangeRate: null,
        linkedTransactions: doc.links.map((id) => ({ id, transactionType: id.split('-')[0]!.toLowerCase(), linkType: 'quantity', amount: null })),
        ...(buys && doc.kind !== 'PURCHASE_ORDER' ? { itemLines: lines, itemGroupLines: [], expenseLines: [] } : { lines, lineGroups: [] }),
        ...{
          INVOICE: { dueDate: doc.due, subtotal: total.toFixed(2), salesTaxTotal: '0.00', balanceRemaining: open, isPaid: doc.paid },
          CREDIT_MEMO: { totalAmount: total.toFixed(2), creditRemaining: open },
          BILL: { dueDate: doc.due, amountDue: total.toFixed(2), isPaid: doc.paid },
          VENDOR_CREDIT: { creditAmount: total.toFixed(2), openAmount: open },
          PURCHASE_ORDER: { expectedDate: doc.expected, totalAmount: total.toFixed(2), isFullyReceived: doc.lines.every((l) => (l.received ?? 0) >= l.qty), isManuallyClosed: doc.closed && doc.lines.some((l) => (l.received ?? 0) < l.qty) },
          SALES_ORDER: { totalAmount: total.toFixed(2), isManuallyClosed: false, isFullyInvoiced: doc.closed },
        }[doc.kind],
      });
    }
  }

  private answer(method: string, path: string, query: URLSearchParams, body: Row | undefined): Answer {
    if (path === 'health-check') return ok({ status: 'ok', duration: 5 });
    const [list, id] = path.split('/') as [string, string | undefined];
    if (method === 'POST' && (list === 'estimates' || list === 'sales-orders') && !id) return this.save(list, body!);
    const rows = this.documents[list as 'estimates']?.length ? this.documents[list as 'estimates'] : (this.lists[list] ?? this.documents[list as 'estimates']);
    if (!rows) return refused(`There is no ${path}`, 'RESOURCE_MISSING', 'INVALID_REQUEST_ERROR', 404);
    if (id) {
      const row = rows.find((r) => r.id === decodeURIComponent(id));
      return row ? ok(row) : refused(`Object "${id}" specified in the request cannot be found.`);
    }
    const url = `${BASE}${list}`;

    const ids = query.getAll('ids');
    if (ids.length > 0) {
      const found = ids.map((i) => rows.find((r) => r.id === i));
      return found.every(Boolean) ? ok({ objectType: 'list', url, data: found, nextCursor: null, remainingCount: 0, hasMore: false }) : refused('Object specified in the request cannot be found.');
    }
    const cursor = query.get('cursor');
    if (cursor && !this.cursors.has(cursor)) return refused('This cursor has expired.', 'INVALID_CURSOR', 'INVALID_REQUEST_ERROR');
    const status = query.get('status') ?? 'active';
    const start = query.get('refNumberStartsWith');
    const [changed, first, last] = ['updatedAfter', 'transactionDateFrom', 'transactionDateTo'].map((k) => query.get(k));
    if (changed && (first || last)) return refused('updatedAfter and transactionDateFrom cannot be used together.', 'INVALID_REQUEST', 'INVALID_REQUEST_ERROR');
    const all = cursor
      ? this.cursors.get(cursor)!
      : rows.filter((r) => (r.isActive === undefined || status === 'all' || r.isActive === (status === 'active')) && (!start || String(r.refNumber).startsWith(start))
          && (!changed || !r.updatedAt || Date.parse(r.updatedAt) >= Date.parse(changed)) && (!first || r.transactionDate >= first) && (!last || r.transactionDate <= last));
    const limit = query.get('limit');
    // These two have no pages: a limit cuts them off and nothing says so.
    if (list === 'price-levels' || list === 'unit-of-measure-sets') return ok({ objectType: 'list', url, data: all.slice(0, limit ? Number(limit) : undefined) });
    const size = Number(limit ?? PAGE);
    if (size > PAGE) return refused(`limit must be at most ${PAGE}`, 'INVALID_LIMIT', 'INVALID_REQUEST_ERROR');
    const rest = all.slice(size);
    const nextCursor = rest.length > 0 ? `cur_${this.cursors.size}` : null;
    if (nextCursor) this.cursors.set(nextCursor, rest);
    return ok({ objectType: 'list', url, data: all.slice(0, size), nextCursor, remainingCount: rest.length, hasMore: rest.length > 0 });
  }

  private save(list: 'estimates' | 'sales-orders', body: Row): Answer {
    if (!this.lists.customers!.some((c) => c.id === body.customerId)) return refused('There is an invalid reference to the customer.');
    if ((body.refNumber?.length ?? 0) > 11) return refused('The string in the field "RefNumber" is too long.');
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.externalId)) return refused('The external GUID is not valid.');
    if (this.documents[list].some((r) => r.externalId === body.externalId)) return refused('The external GUID must be unique.');
    const lines: Row[] = [];
    for (const l of body.lines as Row[]) {
      const item = Object.values(this.lists).flat().find((r) => r.id === l.itemId && r.fullName);
      if (!item) return refused('There is an invalid reference to the item.');
      const set = this.lists['unit-of-measure-sets']!.find((s) => s.id === item.unitOfMeasureSet?.id);
      if (l.unitOfMeasure && ![set?.baseUnit, ...(set?.relatedUnits ?? [])].some((u) => u?.name === l.unitOfMeasure)) return refused(`The unit of measure "${l.unitOfMeasure}" is not valid for this item.`);
      if (l.rate !== undefined && !/^-?\d{1,10}(\.\d{1,5})?$/.test(l.rate)) return refused('The rate has too many digits.');
      const amount = l.amount ?? (Math.round(l.quantity * Number(l.rate) * 100 + 1e-7) / 100).toFixed(2);
      lines.push({ item: { id: item.id, fullName: item.fullName }, quantity: l.quantity ?? null, unitOfMeasure: l.unitOfMeasure ?? null, rate: l.rate ?? null, amount });
    }
    const subtotal = lines.reduce((sum, l) => sum + Math.round(Number(l.amount) * 100), 0) / 100;
    const saved = { id: `${list}-${this.documents[list].length + 1}`, refNumber: body.refNumber, externalId: body.externalId, customer: { id: body.customerId, fullName: null }, purchaseOrderNumber: body.purchaseOrderNumber ?? null, subtotal: subtotal.toFixed(2), lines };
    this.documents[list].push(saved);
    return ok(saved);
  }
}
