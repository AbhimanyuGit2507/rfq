import fs from 'node:fs';
import { type DistributorItem, dummyDistributor, expectedPrice } from '@cd/eval';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';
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
const itemOf = new Map(d.items.map((i) => [i.sku, i]));
const customerOf = new Map(d.customers.map((c) => [c.number, c]));
const print = (value: unknown) => fs.writeSync(1, `${JSON.stringify(value)}\n`);
/** Odoo 19 adds up unrounded lines, a quote the line totals the buyer sees. Half a cent a line is all that can make. */
const rounding = (lines: number) => 0.005 * lines + 0.0001;
const close = (a: unknown, b: unknown, within = 1e-6) => Math.abs(Number(a) - Number(b)) <= within;

let stack: Stack;
let odoo: OdooServer;
let line: Awaited<ReturnType<typeof breakableLine>>;
const inTenant: TenancyService['withTenant'] extends (t: string, fn: infer F, ...r: never[]) => unknown ? (fn: F) => Promise<any> : never = (fn) =>
  stack.get<TenancyService>(TenancyService).withTenant(TENANT, fn);
const until = async (what: string, ready: () => Promise<boolean>, seconds = 100) => {
  for (let i = 0; i < seconds * 5; i++) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Waited too long for ${what}`);
};
const quoteOf = async (id: string) => (await stack.api('get', `/v1/quotes/${id}`).expect(200)).body;

/** Sends all of these emails at once and gives back the drafted quotes in the same order. */
async function quotesFor(requests: Array<{ from: string; lines: Array<{ qty: number; unit: string; text: string }> }>, tag: string) {
  await Promise.all(
    requests.map((r, i) =>
      stack.deliver({ from: r.from, subject: `RFQ ${tag}-${i}`, body: `Please quote\n${r.lines.map((l) => `${l.qty} ${l.unit} ${l.text}`).join('\n')}\n` }),
    ),
  );
  const find = () => inTenant((tx) => tx.rfq.findMany({ where: { message: { subject: { startsWith: `RFQ ${tag}-` } } }, include: { message: { select: { subject: true } } } }));
  await until(`${requests.length} drafts`, async () => (await find()).filter((r: any) => r.drafted_at || r.status === 'failed').length === requests.length);
  const rfqs = await find();
  return Promise.all(
    requests.map(async (_, i) => {
      const rfq = rfqs.find((r: any) => r.message.subject === `RFQ ${tag}-${i}`);
      const quote = await inTenant((tx) => tx.quotation.findFirstOrThrow({ where: { rfq_id: rfq.id } }));
      return quoteOf(quote.id);
    }),
  );
}

const orderIn = async (reference: string) => {
  const orders = await odoo.read('sale.order', [['origin', '=', reference]], ['name', 'state', 'partner_id', 'amount_untaxed', 'client_order_ref']);
  const unit = (await odoo.call('sale.order.line', 'fields_get', [['product_uom_id']])).product_uom_id ? 'product_uom_id' : 'product_uom';
  const lines = await odoo.read('sale.order.line', [['order_id.origin', '=', reference], ['display_type', '=', false]], ['product_id', 'product_uom_qty', unit, 'price_unit', 'discount', 'price_subtotal']);
  const products = await odoo.read('product.product', [['id', 'in', lines.map((l) => l.product_id[0])]], ['default_code']);
  return { orders, lines: lines.map((l) => ({ ...l, sku: products.find((p) => p.id === l.product_id[0])?.default_code, unit: l[unit][1] })) };
};

describe.runIf(address)('a whole distributor in Odoo', () => {
  /** Quotes that were sent, with what was asked for and the reference they carry in Odoo. */
  const written: Array<{ id: string; reference: string; total: number; request: number }> = [];

  beforeAll(async () => {
    odoo = new OdooServer(address!);
    if ((await odoo.call('product.product', 'search_count', [[['default_code', '=', d.items[0]!.sku]]])) === 0) {
      await odoo.load(d, { priceDecimals, user: USER });
    }
    line = await breakableLine(odoo.url);
    stack = await startStack({ ERP_ALLOW_PRIVATE_HOSTS: 'true' });
  }, 400_000);
  afterAll(async () => {
    await stack?.close();
    await line?.close();
  });

  it('reads every item and customer by itself after connecting', async () => {
    const from = Date.now();
    await stack.api('post', '/v1/erp/connect/ODOO', { credentials: { url: line.url, database: odoo.database, login: USER.login, apiKey: USER.key } }).expect(201);
    await until('the first sync', async () => (await inTenant((tx) => tx.syncRun.count({ where: { status: { in: ['success', 'failed'] } } }))) >= 2);
    print({ firstSyncSeconds: Math.round((Date.now() - from) / 1000) });
    expect((await inTenant((tx) => tx.syncRun.findMany())).map((r: any) => [r.entity, r.status]).sort()).toEqual([['catalog', 'success'], ['customers', 'success']]);

    const rows = new Map<string, any>((await inTenant((tx) => tx.catalogItem.findMany())).map((r: any) => [r.sku, r]));
    const unlike = d.items.filter((i) => {
      const r = rows.get(i.sku);
      const units = (r?.uom_conversions ?? []) as Array<{ uom: string; factor: string }>;
      return !(
        r && r.name === i.name && close(r.list_price, i.listPrice) && close(r.standard_cost, i.cost) && close(r.qty_available_cache, i.stock) && r.is_active === i.active &&
        r.base_uom === { Each: 'EA', Foot: 'FT', Pair: 'PR' }[i.unit] &&
        (!i.pack || units.some((u) => u.uom === { Box: 'BX', Roll: 'RL', Dozen: 'DZ' }[i.pack!.name] && Number(u.factor) === i.pack!.holds))
      );
    });
    expect(unlike.slice(0, 3).map((i) => ({ i, r: rows.get(i.sku) }))).toEqual([]);

    const customers = new Map<string, any>((await inTenant((tx) => tx.customer.findMany())).map((c: any) => [c.name, c]));
    expect(d.customers.filter((c) => customers.get(c.name)?.is_active !== c.active).map((c) => c.name)).toEqual([]);
    expect(customers.size).toBe(d.customers.length);
    expect(d.customers.filter((c) => !customers.get(c.name).email_domains.includes(c.contacts[0]!.email.split('@')[1]))).toEqual([]);
  });

  it('drafts every request for the right customer, with the right items and that customer’s prices', async () => {
    const from = Date.now();
    const quotes = await quotesFor(d.requests, 'all');
    const count = { filledRight: 0, filledWrong: 0, leftOpenAlthoughClear: 0, leftOpenRightly: 0, filledAlthoughOpen: 0 };
    const wrong: unknown[] = [];
    for (const [k, r] of d.requests.entries()) {
      const { quotation, version } = quotes[k];
      const customer = customerOf.get(r.customer)!;
      const row = quotation.customer_id && (await inTenant((tx) => tx.customer.findUnique({ where: { id: quotation.customer_id } })));
      if (row?.name !== customer.name) wrong.push({ customer: customer.name, got: row?.name });
      expect(version.lines).toHaveLength(r.lines.length);
      for (const [i, asked] of r.lines.entries()) {
        const l = version.lines[i];
        const got = l.catalog_item_id ? l.sku_snapshot : null;
        if (!got) count[asked.sku ? 'leftOpenAlthoughClear' : 'leftOpenRightly']++;
        else count[!asked.sku ? 'filledAlthoughOpen' : got === asked.sku ? 'filledRight' : 'filledWrong']++;
        if (got && got !== asked.sku) wrong.push({ asked, got });
        if (!got) continue;
        const item = itemOf.get(got)!;
        const each = expectedPrice(d, customer, item, asked.qty * asked.holds);
        const own = Number(l.qty) * Number(l.unit_factor ?? l.conversion_factor ?? 1);
        if (!close(own, asked.qty * asked.holds)) wrong.push({ asked, qty: l.qty, uom: l.uom, own });
        else if (!close(Number(l.unit_price) * Number(l.qty), each * asked.qty * asked.holds, 0.005 + 1e-4 * asked.qty)) {
          wrong.push({ asked, list: customer.priceList, listPrice: item.listPrice, expected: each * asked.holds, got: l.unit_price, uom: l.uom, source: l.price_source });
        }
      }
    }
    print({ requests: d.requests.length, seconds: Math.round((Date.now() - from) / 1000), ...count });
    if (wrong.length) print({ n: wrong.length, wrong: wrong.slice(0, 12), line: quotes[0].version.lines[0] });
    expect(wrong).toEqual([]);

    // A person takes the lines that were left open: the item that was meant, or no quote for that line.
    for (const [k, r] of d.requests.entries()) {
      const id = quotes[k].quotation.id;
      for (const [i, asked] of r.lines.entries()) {
        const l = quotes[k].version.lines[i];
        if (l.catalog_item_id) continue;
        const { version } = await quoteOf(id);
        const item = asked.sku && (await inTenant((tx) => tx.catalogItem.findFirst({ where: { sku: asked.sku! } })));
        if (item) await stack.api('post', `/v1/quotes/${id}/lines/${l.id}/swap`, { rowVersion: version.row_version, catalogItemId: item.id }).expect(201);
        else await stack.api('delete', `/v1/quotes/${id}/lines/${l.id}`, { rowVersion: version.row_version }).expect(200);
      }
    }
    const refused: unknown[] = [];
    const states: Record<string, number> = {};
    for (const [k, { quotation }] of quotes.entries()) {
      const open = await quoteOf(quotation.id);
      if (open.version.lines.length === 0) continue;
      const res = await stack.api('post', `/v1/quotes/${quotation.id}/submit`, { rowVersion: open.version.row_version });
      if (res.status !== 201) {
        refused.push({ error: res.body.error, exceptions: open.version.exceptions?.filter((e: any) => e.severity === 'critical').map((e: any) => e.message) });
        continue;
      }
      states[res.body.quotation.status] = (states[res.body.quotation.status] ?? 0) + 1;
      if (res.body.quotation.status === 'awaiting_approval') {
        const v = res.body.version;
        await stack.api('post', `/v1/quotes/${quotation.id}/approve`, { version: v.version, rowVersion: v.row_version }).expect(201);
      }
      written.push({ id: quotation.id, reference: '', total: Number(res.body.version.total), request: k });
    }
    print({ states, refused: refused.length, first: refused.slice(0, 6) });
    expect(refused).toEqual([]);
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
      const log = await inTenant((tx) => tx.erpWritebackLog.findUniqueOrThrow({ where: { id: first.body.id } }));
      w.reference = log.request_payload.reference;
      const there = await orderIn(w.reference);
      const { version } = await quoteOf(w.id);
      const customer = customerOf.get(d.requests[w.request]!.customer)!;
      if (there.orders.length !== 1 || there.orders[0].partner_id[1] !== customer.name || there.orders[0].state !== 'draft') unlike.push({ reference: w.reference, orders: there.orders });
      if (there.lines.length !== version.lines.length) unlike.push({ reference: w.reference, lines: there.lines.length, quoted: version.lines.length });
      for (const [i, l] of version.lines.entries()) {
        const o = there.lines[i];
        if (o?.sku !== l.sku_snapshot || !close(o.product_uom_qty, l.qty) || !close(o.price_unit, l.unit_price, 5e-7) || o.discount !== 0 || !close(o.price_subtotal, l.extended_price, 0.0051)) {
          unlike.push({ reference: w.reference, sku: l.sku_snapshot, quoted: [l.qty, l.uom, l.unit_price, l.extended_price], odoo: [o?.sku, o?.product_uom_qty, o?.unit, o?.price_unit, o?.price_subtotal] });
        }
      }
      if (!close(there.orders[0]?.amount_untaxed, w.total, rounding(version.lines.length))) unlike.push({ reference: w.reference, total: w.total, odoo: there.orders[0]?.amount_untaxed });
    }
    print({ written: written.length, seconds: Math.round((Date.now() - from) / 1000), unlike: unlike.length, first: unlike.slice(0, 12) });
    expect(unlike).toEqual([]);
  }, 300_000);

  it('quotes what Odoo itself would charge', async () => {
    const unlike: unknown[] = [];
    for (const r of d.requests.slice(0, 40)) {
      const customer = customerOf.get(r.customer)!;
      const lines = r.lines.filter((l) => l.sku).map((l) => ({ sku: l.sku!, qty: l.qty * l.holds }));
      const own = await odoo.ownPrice(customer, lines);
      lines.forEach((l, i) => {
        const mine = expectedPrice(d, customer, itemOf.get(l.sku) as DistributorItem, l.qty);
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
      else expect(first.body).toMatchObject({ status: 'SUCCESS' });
      // Again, as someone who is not sure it worked would do.
      await stack.api('post', `/v1/orders/${order.id}/write`).expect(wasDown ? 201 : 409);
      const log = await inTenant((tx) => tx.erpWritebackLog.findFirstOrThrow({ where: { quotation_id: w.id, target_doc_type: 'SALES_ORDER' } }));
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
    const [now] = await quotesFor([ask([dear!.sku, retired!.sku])], 'change');
    expect(Number(now.version.lines[0].unit_price)).toBe(77);
    // The item list still has it, but Odoo was asked.
    expect(JSON.stringify(now.version.exceptions)).toMatch(/inactive|not active|discontinued/i);

    await odoo.call('product.product', 'create', [[{ name: 'Hex Coupling Nut 1/2-13 Grade 5 Zinc Plated', default_code: 'HCN-050-G5Z', list_price: 1.25 }]]);
    await stack.api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'delta' }).expect(201);
    const [next] = await quotesFor([ask(['HCN-050-G5Z', retired!.sku])], 'next');
    expect(next.version.lines[0]).toMatchObject({ sku_snapshot: 'HCN-050-G5Z' });
    expect(next.version.lines[1].catalog_item_id).toBeNull();
  });

  it('goes on quoting while Odoo is away, and says that the prices were not checked', async () => {
    line.down = true;
    const customer = d.customers.find((c) => c.priceList === null && c.active)!;
    const item = d.items.find((i) => i.active && i.sku.startsWith('TEE-'))!;
    const [quote] = await quotesFor([{ from: customer.contacts[0]!.email, lines: [{ qty: 3, unit: 'ea', text: item.sku }] }], 'away');
    line.down = false;
    expect(quote.version.lines[0].sku_snapshot).toBe(item.sku);
    expect(Number(quote.version.lines[0].unit_price)).toBeCloseTo(Number(item.listPrice), 6);
    print({ away: quote.version.exceptions.map((e: any) => [e.severity, e.code, e.message]) });
  });
});
