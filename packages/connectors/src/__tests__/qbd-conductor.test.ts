import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftErpDocument } from '@cd/contracts';
import { QbdConductorConnector, idempotencyGuid } from '../index.js';

type Handler = (url: URL, init: RequestInit) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;

const ctx = { tenantId: 't1', credentials: { conductorApiKey: 'sk_test', endUserId: 'end_usr_1' } };
let calls: Array<{ method: string; url: URL; headers: Headers; body: any; signal: AbortSignal | null | undefined }> = [];

function stub(handler: Handler) {
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({
      method: init.method ?? 'GET',
      url,
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      signal: init.signal,
    });
    const { status = 200, body } = await handler(url, init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
}

const P = '/v1/quickbooks-desktop';
const emptyPage = { objectType: 'list', data: [], nextCursor: null, hasMore: false, remainingCount: 0 };
const page = (data: unknown[]) => ({ ...emptyPage, data });
const notFound = { status: 400, body: { message: 'Object "X" specified in the request cannot be found.', type: 'INTEGRATION_ERROR', code: 'QBD_REQUEST_ERROR', httpStatusCode: 400 } };

const boltSet = {
  id: 'U1',
  name: 'Count by box',
  isActive: true,
  baseUnit: { name: 'each', abbreviation: 'ea' },
  relatedUnits: [
    { name: 'box', abbreviation: 'bx', conversionRatio: '100' },
    { name: 'thousand', abbreviation: 'M', conversionRatio: '1000' },
  ],
};
const bolt = {
  id: 'I-BOLT',
  name: 'HB-050',
  fullName: 'Bolts:HB-050',
  sku: 'MPN-050',
  salesDescription: '1/2-13 x 2 hex bolt',
  salesPrice: '2.50',
  purchaseCost: '1.10',
  averageCost: '1.05',
  quantityOnHand: 250,
  quantityOnSalesOrder: 40,
  unitOfMeasureSet: { id: 'other-id', fullName: 'Count by box' },
  isActive: true,
};
const plain = { id: 'I-PLAIN', name: 'WASHER', fullName: 'WASHER', sku: null, salesDescription: 'Washer', salesPrice: '0.10', purchaseCost: '0.02', quantityOnHand: 10, quantityOnSalesOrder: 0, unitOfMeasureSet: null, isActive: true };
const service = { id: 'I-SVC', name: 'CUT', fullName: 'CUT', isActive: true, unitOfMeasureSet: null, salesOrPurchaseDetails: { description: 'Cutting', price: '15.00' }, salesAndPurchaseDetails: null };
const freightItem = { id: 'I-FRT', name: 'Freight', fullName: 'Freight', isActive: true, salesOrPurchaseDetails: { description: 'Freight', price: '0' }, salesAndPurchaseDetails: null };
const customer = { id: 'C1', name: 'Acme', fullName: 'Acme', email: 'buyer@acme.test', balance: '10.00', totalBalance: '110.00', creditLimit: '5000.00', priceLevel: null, terms: { id: 'T1', fullName: 'Net 30' }, isActive: true, sublevel: 0 };

/** Behaves like QuickBooks through Conductor for reads: an `ids` list with one unknown id fails as a whole. */
function company(over: { customer?: any; priceLevels?: Record<string, any>; estimates?: any[]; onCreate?: Handler } = {}): Handler {
  const lists: Record<string, any[]> = {
    'inventory-items': [bolt, plain],
    'inventory-assembly-items': [],
    'non-inventory-items': [],
    'service-items': [service],
    'other-charge-items': [freightItem],
    'unit-of-measure-sets': [boltSet],
  };
  return (url, init) => {
    const path = url.pathname.slice(P.length + 1);
    if (init.method === 'POST') return over.onCreate ? over.onCreate(url, init) : { body: { id: 'EST-1', refNumber: JSON.parse(String(init.body)).refNumber } };
    if (path === 'customers/C1') return { body: over.customer ?? customer };
    if (path.startsWith('customers/')) return notFound;
    if (path.startsWith('price-levels/')) return { body: over.priceLevels?.[path.split('/')[1]!] };
    if (path === 'estimates') return { body: page(over.estimates ?? []) };
    const list = lists[path];
    if (!list) return { status: 404, body: { message: `no route ${path}`, type: 'INVALID_REQUEST_ERROR', code: 'X' } };
    const ids = url.searchParams.getAll('ids');
    if (ids.length) {
      const rows = ids.map((i) => list.find((x) => x.id === i));
      return rows.some((r) => !r) ? notFound : { body: page(rows) };
    }
    return { body: page(list) };
  };
}

const estimate = (over: Partial<DraftErpDocument> = {}): DraftErpDocument => ({
  docType: 'ESTIMATE',
  reference: 'Q26000123-2',
  erpCustomerId: 'C1',
  date: '2026-12-17',
  expiry: '2027-01-16',
  memo: 'Rush',
  buyerPo: 'PO-77',
  shipToRef: 'Plant 2 Dock\n100 Main St\nDayton OH 45402',
  lines: [{ erpItemId: 'I-BOLT', qty: '3', uom: 'BX', unitPrice: '240.500000', description: 'Hex bolt' }],
  ...over,
});

beforeEach(() => {
  calls = [];
  QbdConductorConnector.clearItemTypeCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Conductor request format', () => {
  it('asks for every unit set at once, because that list has no pages', async () => {
    const answer = company();
    stub(async (url, init) => {
      const sets = [...Array.from({ length: 200 }, (_, i) => ({ ...boltSet, id: `S${i}`, name: `Set ${i}` })), boltSet];
      if (!url.pathname.endsWith('/unit-of-measure-sets')) return answer(url, init);
      return { body: { objectType: 'list', url: '/v1/quickbooks-desktop/unit-of-measure-sets', data: sets.slice(0, Number(url.searchParams.get('limit') ?? sets.length)) } };
    });
    for await (const { items } of new QbdConductorConnector().syncCatalog(ctx, null)) expect(items.find((i) => i.erpItemId === 'I-BOLT')?.uomConversions).toHaveLength(3);
  });

  it('uses the documented base URL and sends the end user in a header, with a time limit on both sides', async () => {
    stub(() => ({ body: { status: 'ok', duration: 12 } }));
    const h = await new QbdConductorConnector().health(ctx);
    expect(h).toMatchObject({ ok: true, status: 'healthy' });
    const c = calls[0]!;
    expect(c.url.href).toBe('https://api.conductor.is/v1/quickbooks-desktop/health-check');
    expect(c.headers.get('authorization')).toBe('Bearer sk_test');
    expect(c.headers.get('conductor-end-user-id')).toBe('end_usr_1');
    expect(Number(c.headers.get('conductor-timeout-seconds'))).toBeGreaterThan(0);
    expect(c.signal).toBeInstanceOf(AbortSignal);
  });

  it('reports offline when the Web Connector is not running', async () => {
    stub(() => ({ status: 502, body: { message: 'The Web Connector is offline', type: 'INTEGRATION_CONNECTION_ERROR', code: 'INTEGRATION_CONNECTION_NOT_ACTIVE' } }));
    const h = await new QbdConductorConnector().health(ctx);
    expect(h).toMatchObject({ ok: false, status: 'offline' });
    expect(h.message).toContain('Web Connector is offline');
  });

  it('refuses to report health without credentials', async () => {
    stub(() => ({ body: {} }));
    await expect(new QbdConductorConnector().health({ tenantId: 't', credentials: {} })).rejects.toMatchObject({ code: 'CONDUCTOR_AUTH_MISSING' });
    expect(calls).toHaveLength(0);
  });

  it('gives up on a hung connection, and says a write may have been saved', async () => {
    vi.stubGlobal('fetch', (_u: string, init: RequestInit) =>
      new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))),
    );
    const conn = new QbdConductorConnector(undefined, { clientTimeoutMs: 20 });
    await expect(conn.findByReference(ctx, 'ESTIMATE', 'Q26000123-2')).rejects.toMatchObject({ code: 'CONDUCTOR_TIMEOUT', errorClass: 'RETRYABLE' });
    await expect(conn.submit(ctx, 'ESTIMATE', {})).rejects.toMatchObject({ code: 'CONDUCTOR_TIMEOUT', maybeCommitted: true });
  });

  it.each([
    [{ status: 502, body: { message: 'Could not connect', type: 'INTEGRATION_CONNECTION_ERROR', code: 'QBD_CONNECTION_ERROR' } }, 'CONNECTION', false],
    [{ status: 504, body: { message: 'timed out before it was sent to QuickBooks Desktop', type: 'INTEGRATION_CONNECTION_ERROR', code: 'QBD_REQUEST_TIMEOUT' } }, 'RETRYABLE', false],
    [{ status: 504, body: { message: 'timed out after it was sent', type: 'INTEGRATION_CONNECTION_ERROR', code: 'QBD_REQUEST_TIMEOUT' } }, 'RETRYABLE', true],
    [{ status: 500, body: { message: 'oops', type: 'INTERNAL_ERROR', code: 'INTERNAL' } }, 'RETRYABLE', true],
    [{ status: 429, body: { message: 'slow down' } }, 'RETRYABLE', false],
    [{ status: 502, body: { message: 'Invalid rate', type: 'INTEGRATION_ERROR', code: 'QBD_REQUEST_ERROR' } }, 'USER_FIXABLE', false],
    [{ status: 401, body: { message: 'bad key', type: 'AUTHENTICATION_ERROR', code: 'API_KEY_INVALID' } }, 'FATAL', false],
    [{ status: 400, body: { message: "A transaction's external guid must be unique", type: 'INTEGRATION_ERROR', code: 'QBD_REQUEST_ERROR' } }, 'RETRYABLE', true],
  ])('classifies error %#', async (res, errorClass, maybeCommitted) => {
    stub(() => res);
    await expect(new QbdConductorConnector().submit(ctx, 'ESTIMATE', {})).rejects.toMatchObject({ errorClass, maybeCommitted });
  });
});

describe('catalog and customer sync', () => {
  const drain = async (it: AsyncIterable<any>) => {
    const out: any[] = [];
    for await (const p of it) out.push(p);
    return out;
  };

  it('follows every cursor, reads all item types and maps units, stock and cost', async () => {
    const base = company();
    stub((url, init) => {
      if (url.pathname === `${P}/inventory-items`) {
        return url.searchParams.get('cursor') === 'c2'
          ? { body: page([plain]) }
          : { body: { ...emptyPage, data: [bolt], nextCursor: 'c2', hasMore: true, remainingCount: 1 } };
      }
      return base(url, init);
    });
    const pages = await drain(new QbdConductorConnector().syncCatalog(ctx, null));
    const items = pages.flatMap((p) => p.items);
    expect(items.map((i) => i.erpItemId).sort()).toEqual(['I-BOLT', 'I-PLAIN', 'I-SVC']);
    const b = items.find((i) => i.erpItemId === 'I-BOLT');
    expect(b).toMatchObject({
      sku: 'HB-050',
      fullName: 'Bolts:HB-050',
      mpn: 'MPN-050',
      name: '1/2-13 x 2 hex bolt',
      baseUom: 'EA',
      listPrice: '2.50',
      standardCost: '1.10',
      qtyOnHand: '250',
      qtyAvailable: '210',
      itemType: 'inventory',
      isActive: true,
    });
    expect(b.uomConversions.map((u: any) => [u.uom, u.factor])).toEqual([['EA', '1'], ['BX', '100'], ['M', '1000']]);
    expect(items.find((i) => i.erpItemId === 'I-SVC')).toMatchObject({ listPrice: '15.00', itemType: 'service' });

    const itemCalls = calls.filter((c) => c.url.pathname.endsWith('-items'));
    for (const c of itemCalls) {
      expect(c.url.searchParams.get('status')).toBe('all');
      expect(c.url.searchParams.get('limit')).toBe('150');
    }
    // only the last page carries a cursor, so a sync that stops half way starts again
    expect(pages.slice(0, -1).every((p) => p.nextCursor === null)).toBe(true);
    expect(pages.at(-1).nextCursor).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    expect(pages.every((p) => p.isFullSync)).toBe(true);
  });

  it('yields nothing if a later page fails, so no item is taken as deleted', async () => {
    const base = company();
    stub((url, init) => {
      if (url.pathname === `${P}/inventory-items`) {
        return url.searchParams.get('cursor')
          ? { status: 500, body: { message: 'cursor expired' } }
          : { body: { ...emptyPage, data: [bolt], nextCursor: 'c2', hasMore: true } };
      }
      return base(url, init);
    });
    const seen: any[] = [];
    await expect((async () => {
      for await (const p of new QbdConductorConnector().syncCatalog(ctx, null)) seen.push(p);
    })()).rejects.toMatchObject({ errorClass: 'RETRYABLE' });
    expect(seen).toEqual([]);
  });

  it('refuses a truncated list (hasMore without a cursor)', async () => {
    stub(() => ({ body: { ...emptyPage, data: [customer], hasMore: true, nextCursor: null } }));
    await expect(drain(new QbdConductorConnector().syncCustomers(ctx, null))).rejects.toMatchObject({ code: 'CONDUCTOR_BAD_RESPONSE' });
  });

  it('asks only for changes on a delta sync', async () => {
    stub(company());
    const pages = await drain(new QbdConductorConnector().syncCatalog(ctx, { entity: 'catalog', cursor: '2026-12-01T00:00:00+00:00' }));
    expect(calls[0]!.url.searchParams.get('updatedAfter')).toBe('2026-12-01T00:00:00+00:00');
    expect(pages.every((p) => p.isFullSync === false)).toBe(true);
  });

  it('syncs customer price level, terms, balance and business email domain', async () => {
    stub(() => ({
      body: page([
        { ...customer, priceLevel: { id: 'PL1', fullName: 'Contractor' } },
        { ...customer, id: 'C2', fullName: 'Bob', email: 'bob@gmail.com', creditLimit: null },
      ]),
    }));
    const [p] = await drain(new QbdConductorConnector().syncCustomers(ctx, null));
    expect(p.customers[0]).toMatchObject({ erpCustomerId: 'C1', name: 'Acme', priceLevel: 'Contractor', terms: 'Net 30', openBalance: '110.00', creditLimit: '5000.00', emailDomains: ['acme.test'] });
    expect(p.customers[0].creditHold).toBeUndefined();
    expect(p.customers[1]).toMatchObject({ creditLimit: null, emailDomains: [] });
  });

  it('knows a customer by the addresses on its jobs, and does not let the jobs compete for them', async () => {
    const job = { ...customer, id: 'J1', name: 'Dock 4', fullName: 'Acme:Dock 4', sublevel: 1, parent: { id: 'C1', fullName: 'Acme' }, email: 'foreman@site.test' };
    stub(() => ({ body: page([{ ...customer, sublevel: 0, parent: null }, job, { ...job, id: 'J2', name: 'Phase 2', fullName: 'Acme:Dock 4:Phase 2', sublevel: 2, email: 'ann@acme.test' }]) }));
    const [p] = await drain(new QbdConductorConnector().syncCustomers(ctx, null));
    expect(p.customers.map((c: any) => [c.name, c.emailDomains])).toEqual([['Acme', ['acme.test', 'site.test']], ['Acme:Dock 4', []], ['Acme:Dock 4:Phase 2', []]]);
  });
});

describe('live snapshot', () => {
  it('returns price, stock and units for each item, whatever its type', async () => {
    stub(company());
    const snap = await new QbdConductorConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C1', erpItemIds: ['I-BOLT', 'I-SVC'] });
    expect(snap.live).toBe(true);
    expect(snap.items['I-BOLT']).toMatchObject({ unitPrice: '2.50', priceUom: 'EA', unitCost: '1.10', qtyAvailable: '210', isActive: true, validUoms: ['EA', 'BX', 'M'] });
    expect(snap.items['I-SVC']).toMatchObject({ unitPrice: '15.00', isActive: true });
    expect(snap.customer).toMatchObject({ creditLimit: '5000.00', openBalance: '110.00' });
  });

  it('applies a percentage price level exactly', async () => {
    stub(company({
      customer: { ...customer, priceLevel: { id: 'PL1', fullName: 'Contractor' } },
      priceLevels: { PL1: { id: 'PL1', name: 'Contractor', priceLevelType: 'fixed_percentage', fixedPercentage: '-12.5', perItemPriceLevels: [], isActive: true } },
    }));
    const snap = await new QbdConductorConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C1', erpItemIds: ['I-BOLT'] });
    expect(snap.items['I-BOLT']!.unitPrice).toBe('2.1875');
  });

  it('applies a per-item price level only to the listed items', async () => {
    stub(company({
      customer: { ...customer, priceLevel: { id: 'PL2', fullName: 'Contract' } },
      priceLevels: { PL2: { id: 'PL2', name: 'Contract', priceLevelType: 'per_item', fixedPercentage: null, perItemPriceLevels: [{ item: { id: 'I-BOLT', fullName: 'x' }, customPrice: '1.99', customPricePercent: null }], isActive: true } },
    }));
    const snap = await new QbdConductorConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C1', erpItemIds: ['I-BOLT', 'I-PLAIN'] });
    expect(snap.items['I-BOLT']!.unitPrice).toBe('1.99');
    expect(snap.items['I-PLAIN']!.unitPrice).toBe('0.10');
  });

  it('marks an item QuickBooks no longer has as inactive, without losing the others', async () => {
    stub(company());
    const snap = await new QbdConductorConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C1', erpItemIds: ['I-BOLT', 'GONE'] });
    expect(snap.items['GONE']).toMatchObject({ isActive: false });
    expect(snap.items['GONE']!.unitPrice).toBeUndefined();
    expect(snap.items['I-BOLT']!.unitPrice).toBe('2.50');
  });

  it('fails rather than calling items deleted when QuickBooks is unreachable', async () => {
    stub(() => ({ status: 502, body: { message: 'offline', type: 'INTEGRATION_CONNECTION_ERROR', code: 'INTEGRATION_CONNECTION_NOT_ACTIVE' } }));
    await expect(new QbdConductorConnector().getLiveSnapshot(ctx, { erpCustomerId: 'C1', erpItemIds: ['I-BOLT'] })).rejects.toMatchObject({ errorClass: 'CONNECTION' });
  });
});

describe('writing documents', () => {
  it('sends only documented fields, with the unit name QuickBooks knows', async () => {
    stub(company());
    const conn = new QbdConductorConnector();
    const doc = estimate({ freight: { erpItemId: 'I-FRT', amount: '25.00' } });
    expect(await conn.dryRun(ctx, doc)).toEqual({ ok: true, errors: [] });
    const res = await conn.write(ctx, doc, 'idem-1');
    expect(res).toMatchObject({ erpExternalId: 'EST-1', erpReference: 'Q26000123-2', mode: 'erp' });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url.pathname).toBe(`${P}/estimates`);
    expect(post.body).toEqual({
      customerId: 'C1',
      refNumber: 'Q26000123-2',
      externalId: idempotencyGuid('idem-1'),
      transactionDate: '2026-12-17',
      memo: 'Rush | Valid until 2027-01-16',
      purchaseOrderNumber: 'PO-77',
      shippingAddress: { line1: 'Plant 2 Dock', line2: '100 Main St', line3: 'Dayton OH 45402' },
      lines: [
        { itemId: 'I-BOLT', description: 'Hex bolt', quantity: 3, unitOfMeasure: 'box', rate: '240.5' },
        { itemId: 'I-FRT', description: 'Freight', amount: '25.00' },
      ],
    });
  });

  it('says so when QuickBooks saved something else than what was sent', async () => {
    const saved = (change: object) =>
      company({
        onCreate: (_url, init) => {
          const body = JSON.parse(String(init.body));
          return {
            body: {
              id: 'EST-1',
              refNumber: body.refNumber,
              customer: { id: 'C1' },
              lines: [{ item: { id: 'I-BOLT' }, quantity: 3, amount: '721.50' }, { item: { id: 'I-PLAIN' }, quantity: 7, amount: '0.70' }],
              ...change,
            },
          };
        },
      });
    const doc = estimate({
      lines: [
        { erpItemId: 'I-BOLT', qty: '3', uom: 'BX', unitPrice: '240.50' },
        { erpItemId: 'I-PLAIN', qty: '7', uom: 'EA', unitPrice: '0.10' },
      ],
    });
    const write = async (change: object) => {
      stub(saved(change));
      return (await new QbdConductorConnector().write(ctx, doc, 'k')).differences;
    };
    expect(await write({})).toEqual([]);
    expect(await write({ customer: { id: 'C9' } })).toEqual(['It is for another customer']);
    expect(await write({ currency: { id: 'CAD', fullName: 'Canadian Dollar' }, exchangeRate: 0.72 })).toEqual(['It is in Canadian Dollar, the currency of this customer in QuickBooks. The prices were agreed in your own currency']);
    expect(await write({ currency: { id: 'USD', fullName: 'US Dollar' }, exchangeRate: 1 })).toEqual([]);
    expect(await write({ lines: [{ item: { id: 'I-BOLT' }, quantity: 3, amount: '721.50' }] })).toEqual(['It has 1 line, not 2']);
    expect(await write({ lines: [{ item: { id: 'I-BOLT' }, quantity: 3, amount: '700.00' }, { item: { id: 'I-PLAIN' }, quantity: 6, amount: '0.70' }] })).toEqual([
      'Line 1 comes to 700.00, not 721.50',
      'Line 2 has a quantity of 6, not 7',
    ]);
    expect(await write({ lines: undefined })).toEqual(['QuickBooks did not send back the lines, so they could not be compared']);
  });

  it('writes sales orders to the sales order endpoint and omits a unit for items without a unit set', async () => {
    stub(company());
    const conn = new QbdConductorConnector();
    await conn.write(ctx, estimate({ docType: 'SALES_ORDER', lines: [{ erpItemId: 'I-PLAIN', qty: '7', uom: 'EA', unitPrice: '0.10' }] }), 'k');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url.pathname).toBe(`${P}/sales-orders`);
    expect(post.body.lines).toEqual([{ itemId: 'I-PLAIN', quantity: 7, rate: '0.1' }]);
  });

  it('sends the line amount when the price has more decimals than a QuickBooks rate can hold', async () => {
    stub(company());
    await new QbdConductorConnector().write(ctx, estimate({ lines: [{ erpItemId: 'I-PLAIN', qty: '100000', uom: 'EA', unitPrice: '0.012345' }] }), 'k');
    expect(calls.find((c) => c.method === 'POST')!.body.lines).toEqual([{ itemId: 'I-PLAIN', quantity: 100000, amount: '1234.50' }]);
  });

  it('fails the dry run for units, items, freight and lengths QuickBooks would reject', async () => {
    stub(company());
    const rep = await new QbdConductorConnector().dryRun(ctx, estimate({
      reference: 'Q-2026-000123-v2',
      buyerPo: 'X'.repeat(26),
      lines: [
        { erpItemId: 'I-BOLT', qty: '1', uom: 'CS', unitPrice: '1' },
        { erpItemId: 'I-PLAIN', qty: '1', uom: 'BX', unitPrice: '1' },
        { erpItemId: 'GONE', qty: '1', uom: 'EA', unitPrice: '1' },
      ],
      freight: { erpItemId: 'NO-FREIGHT', amount: '5.00' },
    }));
    expect(rep.ok).toBe(false);
    expect(rep.errors.map((e) => [e.code, e.lineIndex])).toEqual([
      ['REFERENCE_TOO_LONG', undefined],
      ['PO_NUMBER_TOO_LONG', undefined],
      ['INVALID_UOM', 0],
      ['INVALID_UOM', 1],
      ['ITEM_NOT_FOUND', 2],
      ['FREIGHT_ITEM_NOT_FOUND', undefined],
    ]);
  });
});

describe('finding a document again', () => {
  const guid = idempotencyGuid('idem-1');

  it('uses a filter that does not fail when nothing matches, and compares exactly', async () => {
    stub(company({ estimates: [{ id: 'E9', refNumber: 'Q26000123-20', externalId: null }] }));
    expect(await new QbdConductorConnector().findByReference(ctx, 'ESTIMATE', 'Q26000123-2')).toBeNull();
    const q = calls[0]!.url.searchParams;
    expect(q.get('refNumberStartsWith')).toBe('Q26000123-2');
    expect(q.has('refNumbers')).toBe(false);
    expect(q.has('refNumber')).toBe(false);
  });

  it('finds the document it wrote with the same reference', async () => {
    const created: any[] = [];
    stub((url, init) => company({
      estimates: created,
      onCreate: (_u, i) => {
        const b = JSON.parse(String(i.body));
        created.push({ id: 'EST-7', ...b });
        return { status: 504, body: { message: 'timed out after it was sent', type: 'INTEGRATION_CONNECTION_ERROR', code: 'QBD_REQUEST_TIMEOUT' } };
      },
    })(url, init));
    const conn = new QbdConductorConnector();
    await expect(conn.write(ctx, estimate(), 'idem-1')).rejects.toMatchObject({ maybeCommitted: true });
    expect(await conn.findByReference(ctx, 'ESTIMATE', 'Q26000123-2', { idempotencyKey: 'idem-1' })).toEqual({ erpExternalId: 'EST-7', erpReference: 'Q26000123-2' });
  });

  it('does not claim a document that carries someone else\'s id', async () => {
    stub(company({ estimates: [{ id: 'E1', refNumber: 'Q26000123-2', externalId: `{${idempotencyGuid('other').toUpperCase()}}` }] }));
    const conn = new QbdConductorConnector();
    expect(await conn.findByReference(ctx, 'ESTIMATE', 'Q26000123-2', { idempotencyKey: 'idem-1' })).toBeNull();
    stub(company({ estimates: [{ id: 'E2', refNumber: 'Q26000123-2', externalId: `{${guid.toUpperCase()}}` }] }));
    expect(await conn.findByReference(ctx, 'ESTIMATE', 'Q26000123-2', { idempotencyKey: 'idem-1' })).toMatchObject({ erpExternalId: 'E2' });
  });
});

describe('charge items for freight and miscellaneous lines', () => {
  it('lists active other-charge and service items', async () => {
    stub(company());
    const items = await new QbdConductorConnector().listChargeItems(ctx);
    expect(items).toEqual([{ erpItemId: 'I-FRT', name: 'Freight' }, { erpItemId: 'I-SVC', name: 'CUT' }]);
  });
});

describe('price levels as rules', () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reads every active level, by percentage and by item, without a limit that would cut the list off', async () => {
    const level = (over: object) => ({ isActive: true, priceLevelType: 'per_item', fixedPercentage: null, perItemPriceLevels: [], ...over });
    stub(() => ({
      body: {
        data: [
          level({ name: 'Wholesale', priceLevelType: 'fixed_percentage', fixedPercentage: '-12.5' }),
          level({
            name: 'Contractor',
            perItemPriceLevels: [
              { item: { id: 'I-BOLT' }, customPrice: '2.10', customPricePercent: null },
              { item: { id: 'I-PLAIN' }, customPrice: null, customPricePercent: '-5' },
              { item: { id: null }, customPrice: '9.99', customPricePercent: null },
            ],
          }),
          level({ name: 'Old', isActive: false, priceLevelType: 'fixed_percentage', fixedPercentage: '-90' }),
        ],
      },
    }));
    const rules = [];
    for await (const p of new QbdConductorConnector().syncPriceRules(ctx)) rules.push(...p.rules);
    expect(rules.map((r) => [r.erpItemId ?? null, r.rulePayload])).toEqual([
      [null, { level: 'Wholesale', pct: '-12.5' }],
      ['I-BOLT', { level: 'Contractor', unit_price: '2.10' }],
      ['I-PLAIN', { level: 'Contractor', pct: '-5' }],
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get('status')).toBe('all');
    expect(calls[0]!.url.searchParams.has('limit')).toBe(false);
  });
});
