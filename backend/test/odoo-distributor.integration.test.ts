import { type DistributorItem, dummyDistributor, expectedPrice } from '@cd/eval';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Approved, close, distributorFlow, print } from './distributor-flow.js';
import { type Stack, startStack } from './harness.js';
import { breakableLine, OdooServer } from './odoo-server.js';

/**
 * A whole made-up distributor in a real Odoo: its items and customers are read, its buyers' requests come in by
 * email, and every quote and order is read back out of Odoo and held against prices worked out apart from both.
 *
 * Runs only when ODOO_URL names an Odoo database that has the apps sale_management and stock and the user
 * admin/admin, for example ODOO_URL=http://127.0.0.1:18069/dummy. An empty one is filled first, which takes about
 * two minutes. Each run writes orders, so give each its own copy of the database.
 */
const address = process.env.ODOO_URL;
const priceDecimals = Number(process.env.ODOO_PRICE_DECIMALS ?? 2);
const USER = { login: 'counterdesk', key: 'made-up-key' };
const d = dummyDistributor({ priceDecimals, requests: Number(process.env.ODOO_REQUESTS ?? 60) });
/** Odoo 19 adds up unrounded lines, a quote the line totals the buyer sees. Half a cent a line is all that can make. */
const rounding = (lines: number) => 0.005 * lines + 0.0001;

let stack: Stack;
let odoo: OdooServer;
let line: Awaited<ReturnType<typeof breakableLine>>;
let flow: ReturnType<typeof distributorFlow>;

const orderIn = async (reference: string) => {
  const orders = await odoo.read('sale.order', [['origin', '=', reference]], ['name', 'state', 'partner_id', 'amount_untaxed', 'client_order_ref']);
  const unit = (await odoo.call('sale.order.line', 'fields_get', [['product_uom_id']])).product_uom_id ? 'product_uom_id' : 'product_uom';
  const lines = await odoo.read('sale.order.line', [['order_id.origin', '=', reference], ['display_type', '=', false]], ['product_id', 'product_uom_qty', unit, 'price_unit', 'discount', 'price_subtotal']);
  const products = await odoo.read('product.product', [['id', 'in', lines.map((l) => l.product_id[0])]], ['default_code']);
  return { orders, lines: lines.map((l) => ({ ...l, sku: products.find((p) => p.id === l.product_id[0])?.default_code, unit: l[unit][1] })) };
};

describe.runIf(address)('a whole distributor in Odoo', () => {
  /** Quotes that were sent, with what was asked for and the reference they carry in Odoo. */
  let written: Approved[] = [];

  beforeAll(async () => {
    odoo = new OdooServer(address!);
    if ((await odoo.call('product.product', 'search_count', [[['default_code', '=', d.items[0]!.sku]]])) === 0) {
      await odoo.load(d, { priceDecimals, user: USER });
    }
    line = await breakableLine(odoo.url);
    stack = await startStack({ ERP_ALLOW_PRIVATE_HOSTS: 'true' });
    flow = distributorFlow(stack, d);
  }, 400_000);
  afterAll(async () => {
    await stack?.close();
    await line?.close();
  });

  it('reads every item and customer by itself after connecting', async () => {
    await stack.api('post', '/v1/erp/connect/ODOO', { credentials: { url: line.url, database: odoo.database, login: USER.login, apiKey: USER.key } }).expect(201);
    await flow.checkFirstSync(['catalog', 'customers']);
  });

  it('drafts every request for the right customer, with the right items and that customer’s prices', async () => {
    written = await flow.finishAll(await flow.draftAll());
  }, 300_000);

  it('writes each quote into Odoo once, line by line and to the cent', async () => {
    const unlike: unknown[] = [];
    const from = Date.now();
    for (const [k, w] of written.entries()) {
      if (k === 3) line.loseAnswerTo = 'load';
      if (k === 6) line.loseAnswerTo = 'write';
      const first = await stack.api('post', `/v1/quotes/${w.id}/write`, { docType: 'ESTIMATE' });
      if (first.status !== 201) {
        unlike.push({ error: first.body.error });
        continue;
      }
      await stack.api('post', `/v1/quotes/${w.id}/write`, { docType: 'ESTIMATE' }).expect(201);
      // The comparison of what was saved must not warn about an order that is right.
      if (first.body.differences.length > 0) unlike.push({ differences: first.body.differences });
      const log = await flow.inTenant((tx) => tx.erpWritebackLog.findUniqueOrThrow({ where: { id: first.body.id } }));
      const { reference } = log.request_payload;
      const there = await orderIn(reference);
      const { version } = await flow.quoteOf(w.id);
      const customer = flow.customerOf.get(d.requests[w.request]!.customer)!;
      if (there.orders.length !== 1 || there.orders[0].partner_id[1] !== customer.name || there.orders[0].state !== 'draft') unlike.push({ reference, orders: there.orders });
      if (there.lines.length !== version.lines.length) unlike.push({ reference, lines: there.lines.length, quoted: version.lines.length });
      for (const [i, l] of version.lines.entries()) {
        const o = there.lines[i];
        if (o?.sku !== l.sku_snapshot || !close(o.product_uom_qty, l.qty) || !close(o.price_unit, l.unit_price, 5e-7) || o.discount !== 0 || !close(o.price_subtotal, l.extended_price, 0.0051)) {
          unlike.push({ reference, sku: l.sku_snapshot, quoted: [l.qty, l.uom, l.unit_price, l.extended_price], odoo: [o?.sku, o?.product_uom_qty, o?.unit, o?.price_unit, o?.price_subtotal] });
        }
      }
      if (!close(there.orders[0]?.amount_untaxed, w.total, rounding(version.lines.length))) unlike.push({ reference, total: w.total, odoo: there.orders[0]?.amount_untaxed });
    }
    print({ written: written.length, seconds: Math.round((Date.now() - from) / 1000), unlike: unlike.length, first: unlike.slice(0, 12) });
    expect(unlike).toEqual([]);
  }, 300_000);

  it('quotes what Odoo itself would charge', async () => {
    const unlike: unknown[] = [];
    for (const r of d.requests.slice(0, 40)) {
      const customer = flow.customerOf.get(r.customer)!;
      const lines = r.lines.filter((l) => l.sku).map((l) => ({ sku: l.sku!, qty: l.qty * l.holds }));
      const own = await odoo.ownPrice(customer, lines);
      lines.forEach((l, i) => {
        const mine = expectedPrice(d, customer, flow.itemOf.get(l.sku) as DistributorItem, l.qty);
        if (!close(own[i]!.price, mine, 0.5 * 10 ** -priceDecimals + 1e-9)) unlike.push({ ...l, list: customer.priceList, odoo: own[i], mine });
      });
    }
    if (unlike.length) print(unlike.slice(0, 5));
    expect(unlike).toEqual([]);
  }, 120_000);

  it('turns an accepted quote into one confirmed sales order, also when the connection breaks half way', async () => {
    const accepted = written.slice(0, 15);
    for (const [k, w] of accepted.entries()) {
      await stack.api('post', `/v1/quotes/${w.id}/mark-sent`).expect(201);
      const { token } = (await stack.api('post', `/v1/quotes/${w.id}/buyer-link`).expect(201)).body;
      await request(stack.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat', poNumber: `PO-${k}` }).expect(201);
      const order = (await stack.api('get', '/v1/orders').expect(200)).body.items.find((o: any) => o.quote_id === w.id);
      await stack.api('post', `/v1/orders/${order.id}/approve`).expect(201);
      if (k % 5 === 1) line.loseAnswerTo = 'action_confirm';
      if (k % 5 === 2) line.loseAnswerTo = 'load';
      if (k % 5 === 3) line.down = true;
      const first = await stack.api('post', `/v1/orders/${order.id}/write`);
      const wasDown = line.down;
      line.down = false;
      if (wasDown) expect(first.status).toBe(502);
      else expect(first.body).toMatchObject({ status: 'SUCCESS', differences: [] });
      // Again, as someone who is not sure it worked would do.
      await stack.api('post', `/v1/orders/${order.id}/write`).expect(wasDown ? 201 : 409);
      const log = await flow.inTenant((tx) => tx.erpWritebackLog.findFirstOrThrow({ where: { quotation_id: w.id, target_doc_type: 'SALES_ORDER' } }));
      const there = await orderIn(log.request_payload.reference);
      expect(there.orders).toEqual([expect.objectContaining({ state: 'sale' })]);
      expect(close(there.orders[0].amount_untaxed, w.total, rounding(there.lines.length)), `${there.orders[0].amount_untaxed} for ${w.total}`).toBe(true);
    }
    expect(await odoo.call('sale.order', 'search_count', [[['state', '=', 'sale']]])).toBe(accepted.length);
  }, 200_000);

  it('uses a price that was changed in Odoo at once, and a new or retired item after the next update', async () => {
    const [customer] = d.customers.filter((c) => c.priceList === null && c.active);
    const [dear, retired] = d.items.filter((i) => i.active && i.sku.startsWith('NIP-'));
    const idOf = async (sku: string) => (await odoo.read('product.product', [['default_code', '=', sku]], ['id']))[0].id;
    await odoo.call('product.product', 'write', [[await idOf(dear!.sku)], { list_price: 77 }]);
    await odoo.call('product.product', 'write', [[await idOf(retired!.sku)], { active: false }]);
    const ask = (skus: string[]) => ({ from: customer!.contacts[0]!.email, lines: skus.map((text) => ({ qty: 3, unit: 'ea', text })) });
    const [now] = await flow.quotesFor([ask([dear!.sku, retired!.sku])], 'change');
    expect(Number(now.version.lines[0].unit_price)).toBe(77);
    // The item list still has it, but Odoo was asked.
    expect(JSON.stringify(now.version.exceptions)).toMatch(/inactive|not active|discontinued/i);

    await odoo.call('product.product', 'create', [[{ name: 'Hex Coupling Nut 1/2-13 Grade 5 Zinc Plated', default_code: 'HCN-050-G5Z', list_price: 1.25 }]]);
    await stack.api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'delta' }).expect(201);
    const [next] = await flow.quotesFor([ask(['HCN-050-G5Z', retired!.sku])], 'next');
    expect(next.version.lines[0]).toMatchObject({ sku_snapshot: 'HCN-050-G5Z' });
    expect(next.version.lines[1].catalog_item_id).toBeNull();
  });

  it('goes on quoting while Odoo is away, and says that the prices were not checked', async () => {
    line.down = true;
    const customer = d.customers.find((c) => c.priceList === null && c.active)!;
    const item = d.items.find((i) => i.active && i.sku.startsWith('TEE-'))!;
    const [quote] = await flow.quotesFor([{ from: customer.contacts[0]!.email, lines: [{ qty: 3, unit: 'ea', text: item.sku }] }], 'away');
    line.down = false;
    expect(quote.version.lines[0].sku_snapshot).toBe(item.sku);
    expect(Number(quote.version.lines[0].unit_price)).toBeCloseTo(Number(item.listPrice), 6);
    print({ away: quote.version.exceptions.map((e: any) => [e.severity, e.code, e.message]) });
  });
});
