import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogPage, CustomerPage, DraftErpDocument, LiveCommercialSnapshot } from '@cd/contracts';
import { OdooConnector } from '../index.js';
import { isPublicAddress, odooIdPrefix, OdooTransport } from '../odoo-client.js';

/**
 * The answers are those of real Odoo servers, saved once and played back. To save them again, start an empty
 * database with the apps sale_management and stock and run this file with, for example,
 * ODOO_RECORD_19=http://127.0.0.1:18069/bench19 (admin/admin). All items and names are made up.
 */
interface Saved {
  ids: Record<'bolt' | 'nut' | 'freight' | 'old' | 'buyer' | 'plain' | 'pack' | 'abroad' | 'moved', number>;
  /** After everything was entered and before the stock of `moved` changed. */
  stockChangedAfter: string;
  calls: Record<string, string[]>;
}

const real = async (url: URL, body: string) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return { status: res.status, text: await res.text() };
};

async function setUp(base: string, database: string): Promise<Pick<Saved, 'ids' | 'stockChangedAfter'>> {
  const rpc = async (service: string, method: string, args: unknown[]) => {
    const { text } = await real(new URL('/jsonrpc', base), JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args } }));
    const json = JSON.parse(text);
    if (json.error) throw new Error(JSON.stringify(json.error.data?.message ?? json.error));
    return json.result;
  };
  const uid = await rpc('common', 'authenticate', [database, 'admin', 'admin', {}]);
  const x = (model: string, method: string, args: unknown[], kw: object = {}) => rpc('object', 'execute_kw', [database, uid, 'admin', model, method, args, kw]);
  const has = async (model: string, field: string) => Object.keys(await x(model, 'fields_get', [[field]])).includes(field);

  const settings = await x('res.config.settings', 'create', [{ group_product_pricelist: true, group_uom: true }]);
  await x('res.config.settings', 'execute', [[settings]]);
  const group = async (xmlid: string) => {
    const [module, name] = xmlid.split('.');
    return (await x('ir.model.data', 'search_read', [[['module', '=', module], ['name', '=', name]]], { fields: ['res_id'] }))[0].res_id;
  };
  const groups = await Promise.all(['base.group_user', 'sales_team.group_sale_salesman_all_leads'].map(group));
  await x('res.users', 'create', [
    { name: 'Counterdesk', login: 'counterdesk', password: 'made-up-key', [(await has('res.users', 'group_ids')) ? 'group_ids' : 'groups_id']: [[6, 0, groups]] },
  ]);
  const newUnits = await has('product.product', 'uom_ids');
  const [each] = await x('uom.uom', 'search', [[['name', '=', 'Units']]]);
  const pack = newUnits
    ? await x('uom.uom', 'create', [{ name: 'Box', relative_factor: 50, relative_uom_id: each }])
    : await x('uom.uom', 'create', [{ name: 'Box', category_id: (await x('uom.uom', 'read', [[each], ['category_id']]))[0].category_id[0], uom_type: 'bigger', ratio: 50 }]);
  const item = (values: object) => x('product.product', 'create', [values]);
  const bolt = await item({
    name: 'Hex Bolt 1/2-13 x 2 316 Stainless Steel', default_code: 'HB-316', list_price: 10, standard_price: 4, is_storable: true,
    ...(newUnits ? { uom_ids: [[6, 0, [pack]]] } : {}),
  });
  const nut = await item({ name: 'Hex Nut 1/2-13 316 Stainless Steel', default_code: 'HN-316', list_price: 3 });
  const freight = await item({ name: 'Freight', type: 'service', list_price: 0 });
  const old = await item({ name: 'Old washer', default_code: 'FW-OLD', list_price: 1, active: false });
  const [stock] = await x('stock.location', 'search', [[['usage', '=', 'internal']]], { limit: 1 });
  const quant = await x('stock.quant', 'create', [{ product_id: bolt, location_id: stock, inventory_quantity: 4200 }], { context: { inventory_mode: true } });
  await x('stock.quant', 'action_apply_inventory', [[quant]]).catch(() => undefined);
  const base10 = await x('product.pricelist', 'create', [
    { name: 'Trade', item_ids: [[0, 0, { applied_on: '3_global', compute_price: 'percentage', percent_price: 10, min_quantity: 50 }]] },
  ]);
  const list = await x('product.pricelist', 'create', [
    {
      name: 'Harbor contract',
      item_ids: [
        [0, 0, { applied_on: '0_product_variant', product_id: bolt, compute_price: 'fixed', fixed_price: 7.5, min_quantity: 1 }],
        [0, 0, { applied_on: '0_product_variant', product_id: bolt, compute_price: 'fixed', fixed_price: 6, min_quantity: 100 }],
        [0, 0, { applied_on: '3_global', compute_price: 'formula', base: 'pricelist', base_pricelist_id: base10 }],
      ],
    },
  ]);
  const buyer = await x('res.partner', 'create', [
    { name: 'Harbor Marine', is_company: true, email: 'office@harbor.test', child_ids: [[0, 0, { name: 'Dana Ruiz', email: 'dana@yard.harbor.test' }], [0, 0, { name: 'Lee', email: 'lee@gmail.com' }]] },
  ]);
  await x('res.partner', 'write', [[buyer], { property_product_pricelist: list }]);
  const plain = await x('res.partner', 'create', [{ name: 'Lakeside Fabrication', is_company: true }]);
  const [euro] = await x('res.currency', 'search', [[['name', '=', 'EUR']]], { limit: 1, context: { active_test: false } });
  await x('res.currency', 'write', [[euro], { active: true }]);
  const abroad = await x('res.partner', 'create', [{ name: 'Rotterdam Marine', is_company: true }]);
  await x('res.partner', 'write', [[abroad], { property_product_pricelist: await x('product.pricelist', 'create', [{ name: 'Europe', currency_id: euro }]) }]);
  const moved = await item({ name: 'Flat Washer 1/2', default_code: 'FW-050', list_price: 1, is_storable: true });
  await new Promise((r) => setTimeout(r, 3_000));
  const stockChangedAfter = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 2_000));
  const more = await x('stock.quant', 'create', [{ product_id: moved, location_id: stock, inventory_quantity: 35 }], { context: { inventory_mode: true } });
  await x('stock.quant', 'action_apply_inventory', [[more]]).catch(() => undefined);
  return { ids: { bolt, nut, freight, old, buyer, plain, pack, abroad, moved }, stockChangedAfter };
}

describe.each(['18', '19'])('Odoo %s', (version) => {
  const file = new URL(`./fixtures/odoo-${version}.json`, import.meta.url);
  const from = process.env[`ODOO_RECORD_${version}`];
  const server = new URL(from ?? 'http://127.0.0.1/bench');
  const database = server.pathname.slice(1);
  let saved: Saved;
  const played: Record<string, number> = {};
  /** Set to cut the connection once this method has been carried out. */
  let cutAfter: string | null = null;
  /** Set to have Odoo refuse this method once, the way it does when a rule of the company forbids it. */
  let refuse: string | null = null;

  const transport: OdooTransport = async (url, raw) => {
    const body = raw.replaceAll(`"${database}"`, '"DB"');
    let reply: string;
    if (refuse && raw.includes(`"${refuse}"`)) {
      refuse = null;
      return { status: 200, text: JSON.stringify({ error: { message: 'Odoo Server Error', data: { name: 'odoo.exceptions.UserError', message: 'The customer is blocked' } } }) };
    }
    if (from) {
      reply = (await real(new URL(url.pathname, server.origin), raw)).text;
      (saved.calls[body] ??= []).push(reply);
    } else {
      const answers = saved.calls[body];
      if (!answers) throw new Error(`Never asked before: ${body.slice(0, 400)}`);
      const i = played[body] ?? 0;
      played[body] = i + 1;
      reply = answers[Math.min(i, answers.length - 1)]!;
    }
    if (cutAfter && raw.includes(`"${cutAfter}"`)) {
      cutAfter = null;
      throw new Error('socket hang up');
    }
    return { status: 200, text: reply };
  };
  const odoo = new OdooConnector({ transport });
  const ctx = { tenantId: 't1', credentials: { url: 'https://odoo.test', database, login: 'counterdesk', apiKey: 'made-up-key' } };
  /** Ids carry the server and database they come from, so that they are never taken for a number from elsewhere. */
  let ours = '';
  const id = (k: keyof Saved['ids']) => `${ours}${saved.ids[k]}`;
  const live = (who: keyof Saved['ids'], ...what: Array<keyof Saved['ids']>): Promise<LiveCommercialSnapshot> =>
    odoo.getLiveSnapshot(ctx, { erpCustomerId: id(who), erpItemIds: what.map(id) });
  const doc = (more: Partial<DraftErpDocument> = {}): DraftErpDocument => ({
    docType: 'ESTIMATE',
    reference: 'Q26000001-1',
    erpCustomerId: id('buyer'),
    date: '2026-12-24',
    expiry: '2027-01-23',
    buyerPo: 'PO-7731',
    memo: 'Quote Q-2026-000001 v1',
    shipToRef: 'Pier 4, Toledo OH',
    lines: [
      { erpItemId: id('bolt'), qty: '4', uom: 'BX', unitPrice: '301.250000', description: 'Hex bolt, as asked' },
      { erpItemId: id('nut'), qty: '200', uom: 'EA', unitPrice: '2.123400' },
    ],
    freight: { erpItemId: id('freight'), amount: '45.00' },
    ...more,
  });
  const lines = async (orderId: string) =>
    JSON.parse(
      (
        await transport(
          new URL('https://odoo.test/jsonrpc'),
          JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service: 'object', method: 'execute_kw', args: [database, 2, 'admin', 'sale.order', 'read', [[Number(orderId)], ['name', 'state', 'amount_untaxed', 'client_order_ref', 'order_line', 'currency_id']], {}] } }),
          1000,
        )
      ).text,
    ).result[0];
  const lineRows = async (ids: number[]) =>
    JSON.parse(
      (
        await transport(
          new URL('https://odoo.test/jsonrpc'),
          JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service: 'object', method: 'execute_kw', args: [database, 2, 'admin', 'sale.order.line', 'read', [ids, ['name', 'display_type', 'product_uom_qty', 'price_unit']], {}] } }),
          1000,
        )
      ).text,
    ).result as Array<{ name: string; display_type: string | false; product_uom_qty: number; price_unit: number }>;

  beforeAll(async () => {
    saved = from ? { ...(await setUp(server.origin, database)), calls: {} } : JSON.parse(fs.readFileSync(file, 'utf8'));
    ours = odooIdPrefix(ctx.credentials);
  }, 60_000);
  afterAll(() => {
    if (from) fs.writeFileSync(file, `${JSON.stringify(saved, null, 1).replaceAll(database, 'DB')}\n`);
  });

  it('connects, and says why when it does not', async () => {
    expect(await odoo.health(ctx)).toMatchObject({ ok: true, message: `Odoo ${version} is connected` });
    const wrong = { ...ctx, credentials: { ...ctx.credentials, apiKey: 'nope' } };
    await expect(odoo.health(wrong)).rejects.toMatchObject({ errorClass: 'FATAL', code: 'ODOO_AUTH_REFUSED' });
    await expect(odoo.health({ ...ctx, credentials: { url: 'https://odoo.test' } })).rejects.toMatchObject({ code: 'ODOO_AUTH_MISSING' });
    await expect(odoo.health({ ...ctx, credentials: { ...ctx.credentials, url: 'http://odoo.test' } })).rejects.toThrow('https://');
  });

  it('reads items with their units, cost and free stock', async () => {
    const items: CatalogPage['items'] = [];
    for await (const page of odoo.syncCatalog(ctx, null)) {
      expect(page.isFullSync).toBe(true);
      items.push(...page.items);
    }
    const bolt = items.find((i) => i.erpItemId === id('bolt'))!;
    expect(bolt).toMatchObject({
      sku: 'HB-316', name: 'Hex Bolt 1/2-13 x 2 316 Stainless Steel', itemType: 'inventory', baseUom: 'EA', listPrice: '10', standardCost: '4', qtyAvailable: '4200', isActive: true,
    });
    expect(bolt.uomConversions).toEqual(expect.arrayContaining([{ uom: 'EA', factor: '1', sellable: true }, { uom: 'BX', factor: '50', sellable: true }]));
    expect(items.find((i) => i.erpItemId === id('nut'))).toMatchObject({ itemType: 'non_inventory', qtyAvailable: null, standardCost: null });
    expect(items.find((i) => i.erpItemId === id('old'))).toMatchObject({ isActive: false });
    expect(items.find((i) => i.erpItemId === id('freight'))).toMatchObject({ itemType: 'service', sku: `ODOO-${saved.ids.freight}`, listPrice: null });
  });

  it('reads only what changed since the last time', async () => {
    for await (const page of odoo.syncCatalog(ctx, { entity: 'catalog', cursor: '2099-01-01T00:00:00.000Z' })) {
      expect(page).toMatchObject({ items: [], isFullSync: false });
    }
  });

  it('reads an item again when only its stock changed', async () => {
    const items: CatalogPage['items'] = [];
    for await (const page of odoo.syncCatalog(ctx, { entity: 'catalog', cursor: saved.stockChangedAfter })) items.push(...page.items);
    expect(items.map((i) => [i.sku, i.qtyAvailable])).toEqual([['FW-050', '35']]);
  });

  it('reads customers with the mail domains of the people there', async () => {
    const customers: CustomerPage['customers'] = [];
    for await (const page of odoo.syncCustomers(ctx, null)) customers.push(...page.customers);
    const buyer = customers.find((c) => c.erpCustomerId === id('buyer'))!;
    expect(buyer).toMatchObject({ name: 'Harbor Marine', isActive: true, creditLimit: null });
    expect(buyer.emailDomains.sort()).toEqual(['harbor.test', 'yard.harbor.test']);
    // Not the people there, nor Odoo's own users and company.
    expect(customers.map((c) => c.name).sort()).toEqual(['Harbor Marine', 'Lakeside Fabrication', 'Rotterdam Marine']);
  });

  it('gives the price Odoo would put on the order, at every quantity where it changes', async () => {
    const snap = await live('buyer', 'bolt', 'nut', 'old');
    expect(snap.live).toBe(true);
    expect(snap.items[id('bolt')]).toMatchObject({
      unitPrice: '7.5', priceKind: 'contract', priceUom: 'EA', unitCost: '4', qtyAvailable: '4200', isActive: true,
      priceBreaks: [{ minQty: '100', unitPrice: '6', priceKind: 'contract' }],
    });
    // Ten percent off from fifty on comes from the list this customer's list is built on.
    expect(snap.items[id('nut')]).toMatchObject({ unitPrice: '3', priceKind: 'standard', priceBreaks: [{ minQty: '50', unitPrice: '2.7', priceKind: 'contract' }] });
    expect(snap.items[id('nut')]!.qtyAvailable).toBeUndefined();
    expect(snap.items[id('old')]).toMatchObject({ isActive: false });
  });

  it('says when a price list is in another currency, and uses none of its prices', async () => {
    const snap = await live('abroad', 'bolt');
    expect(snap.items[id('bolt')]!.unitPrice).toBeUndefined();
    expect(snap.priceNote).toMatch(/Europe.*EUR/);
    expect((await live('buyer', 'bolt')).priceNote).toBeUndefined();
  });

  it('calls the list price what it is for everyone else', async () => {
    const item = (await live('plain', 'bolt')).items[id('bolt')]!;
    expect(item).toMatchObject({ unitPrice: '10', priceKind: 'standard' });
    expect(item.priceBreaks).toBeUndefined();
    expect((await odoo.getLiveSnapshot(ctx, { erpCustomerId: '', erpItemIds: ['999999', 'x'] })).items['999999']).toMatchObject({ isActive: false });
  });

  it('checks a document before anything is saved', async () => {
    const report = await odoo.dryRun(ctx, doc({
      erpCustomerId: '999999',
      lines: [
        { erpItemId: id('old'), qty: '1', uom: 'EA', unitPrice: '1' },
        { erpItemId: id('bolt'), qty: '1', uom: 'BOGUS', unitPrice: '1' },
        { erpItemId: '999999', qty: '1', uom: 'EA', unitPrice: '1' },
      ],
    }));
    expect(report.errors.map((e) => e.code)).toEqual(['CUSTOMER_NOT_FOUND', 'ITEM_INACTIVE', 'INVALID_UOM', 'ITEM_NOT_FOUND']);
  });

  it('writes a quote once, with the agreed prices, also when the answer is lost', async () => {
    const quote = doc();
    expect(await odoo.dryRun(ctx, quote)).toEqual({ ok: true, errors: [] });
    expect(await odoo.findByReference(ctx, 'ESTIMATE', quote.reference, { idempotencyKey: 'k1' })).toBeNull();

    cutAfter = 'load';
    await expect(odoo.write(ctx, quote, 'k1')).rejects.toMatchObject({ errorClass: 'RETRYABLE', maybeCommitted: true });
    // An order without lines is not a written quote.
    expect(await odoo.findByReference(ctx, 'ESTIMATE', quote.reference, { idempotencyKey: 'k1' })).toBeNull();
    const first = await odoo.write(ctx, quote, 'k1');
    expect(await odoo.write(ctx, quote, 'k1')).toEqual(first);
    expect(await odoo.findByReference(ctx, 'ESTIMATE', quote.reference, { idempotencyKey: 'k1' })).toEqual({
      erpExternalId: first.erpExternalId,
      erpReference: first.erpReference,
    });
    // The same number under another key is someone else's document.
    expect(await odoo.findByReference(ctx, 'ESTIMATE', quote.reference, { idempotencyKey: 'k2' })).toBeNull();

    const order = await lines(first.erpExternalId);
    expect(order).toMatchObject({ state: 'draft', client_order_ref: 'PO-7731' });
    // The ship-to is saved with the lines, so an order cannot be there without it.
    const rows = await lineRows(order.order_line);
    expect(rows.map((r) => r.display_type)).toEqual([false, false, false, 'line_note']);
    expect(rows[3]!.name).toBe('Quote Q-2026-000001 v1\nShip to: Pier 4, Toledo OH');
    // 4 x 301.25 + 200 x 2.1234 + 45
    expect(order.amount_untaxed).toBeCloseTo(1674.68, 2);
  });

  it('writes the order in the currency it was quoted in, whatever the customer’s price list says', async () => {
    const written = await odoo.write(ctx, doc({ erpCustomerId: id('abroad'), reference: 'Q26000009-1' }), 'key-abroad');
    expect(written.differences).toEqual([]);
    const order = await lines(written.erpExternalId);
    expect(order.currency_id[1]).toBe('USD');
    expect((await lineRows(order.order_line)).filter((l) => !l.display_type).map((l) => l.price_unit)).toEqual([301.25, 2.1234, 45]);
  });

  it('confirms a sales order, and finishes one that was cut off before that', async () => {
    const order = doc({ docType: 'SALES_ORDER', reference: 'PABCDEF', lines: [{ erpItemId: id('nut'), qty: '10', uom: 'EA', unitPrice: '3' }], freight: undefined });
    cutAfter = 'write';
    await expect(odoo.write(ctx, order, 'k3')).rejects.toMatchObject({ maybeCommitted: true });
    expect(await odoo.findByReference(ctx, 'SALES_ORDER', 'PABCDEF', { idempotencyKey: 'k3' })).toMatchObject({ unfinished: true });
    const done = await odoo.write(ctx, order, 'k3');
    expect(await lines(done.erpExternalId)).toMatchObject({ state: 'sale', amount_untaxed: 30 });
    expect(await odoo.findByReference(ctx, 'SALES_ORDER', 'PABCDEF', { idempotencyKey: 'k3' })).toEqual({ erpExternalId: done.erpExternalId, erpReference: done.erpReference });
  });

  it('confirms a corrected sales order with the corrected lines, not those of the first attempt', async () => {
    const order = (qty: string, unitPrice: string) =>
      doc({ docType: 'SALES_ORDER', reference: 'PCORR', lines: [{ erpItemId: id('nut'), qty, uom: 'EA', unitPrice }], freight: undefined });
    refuse = 'action_confirm';
    const failed = await odoo.write(ctx, order('1000', '2'), 'k5').catch((e: unknown) => e);
    // Odoo has the order, so nobody may be told that nothing was written.
    expect(failed).toMatchObject({ errorClass: 'USER_FIXABLE', maybeCommitted: true });
    expect((failed as Error).message).toMatch(/^Odoo saved this as draft S\d+ but did not confirm it: The customer is blocked/);
    const done = await odoo.write(ctx, order('100', '2.5'), 'k5');
    const saved = await lines(done.erpExternalId);
    expect(saved).toMatchObject({ state: 'sale', amount_untaxed: 250 });
    expect((await lineRows(saved.order_line)).filter((r) => !r.display_type)).toMatchObject([{ product_uom_qty: 100, price_unit: 2.5 }]);
  });

  it('does not take a number from somewhere else for one of its own', async () => {
    const elsewhere = [String(saved.ids.buyer), `odoo:000000:${saved.ids.buyer}`];
    for (const erpCustomerId of elsewhere) {
      const report = await odoo.dryRun(ctx, doc({ erpCustomerId }));
      expect(report.errors.map((e) => e.code), erpCustomerId).toEqual(['CUSTOMER_NOT_FOUND']);
    }
    const snap = await odoo.getLiveSnapshot(ctx, { erpCustomerId: id('buyer'), erpItemIds: [String(saved.ids.bolt)] });
    expect(snap.items[String(saved.ids.bolt)]).toEqual({ erpItemId: String(saved.ids.bolt), isActive: false, validUoms: [] });
  });

  it('offers service items for freight', async () => {
    expect(await odoo.listChargeItems(ctx)).toContainEqual({ erpItemId: id('freight'), name: 'Freight' });
  });
});

describe('Odoo units', () => {
  it('reads m as metre, because M is a thousand here', async () => {
    const answers: Record<string, unknown> = {
      authenticate: 2,
      fields_get: { name: {}, factor: {}, uom_id: {}, uom_ids: {}, default_code: {}, active: {}, sale_ok: {}, lst_price: {}, type: {}, categ_id: {} },
      'uom.uom': [{ id: 5, name: 'm', factor: 1 }, { id: 6, name: 'km', factor: 1000 }],
      'product.product': [{ id: 9, name: 'Chain 1/4 in', display_name: 'Chain 1/4 in', default_code: 'CH-14', uom_id: [5, 'm'], uom_ids: [6], active: true, sale_ok: true, lst_price: 4, type: 'consu', categ_id: false }],
    };
    const transport: OdooTransport = async (_url, body) => {
      const { params } = JSON.parse(body) as { params: { method: string; args: unknown[] } };
      const [, , , model, method] = params.args as string[];
      const result = params.method === 'execute_kw' ? (method === 'fields_get' ? answers.fields_get : answers[model!]) : answers[params.method];
      return { status: 200, text: JSON.stringify({ result }) };
    };
    const ctx = { tenantId: 't1', credentials: { url: 'https://odoo.test', database: 'd', login: 'l', apiKey: 'k' } };
    for await (const { items } of new OdooConnector({ transport }).syncCatalog(ctx, null)) {
      expect(items[0]).toMatchObject({ baseUom: 'METER', uomConversions: [{ uom: 'METER', factor: '1' }, { uom: 'KM', factor: '1000' }] });
    }
  });
});

describe('boxes in Odoo 18, where every item shares the units of its kind', () => {
  const kind = { category_id: [1, 'Unit'] };
  const box = (holds: number) => ({ id: holds, name: 'Box', factor: 1 / holds, ...kind });
  const ctx = { tenantId: 't1', credentials: { url: 'https://odoo.test', database: 'd', login: 'l', apiKey: 'k' } };
  const connector = (boxes: number[], pack: object | null, asked: string[] = []) => {
    const answers: Record<string, object[]> = {
      'uom.uom': [{ id: 1, name: 'Units', factor: 1, ...kind }, ...boxes.map(box)],
      'product.product': [{ id: 7, name: 'A', display_name: 'A', default_code: 'A', uom_id: [1, 'Units'], active: true, sale_ok: true, lst_price: 1, type: 'consu', categ_id: false }],
      'product.packaging': pack ? [{ id: 1, product_id: [7, 'A'], ...pack }] : [],
    };
    const transport: OdooTransport = async (_url, body) => {
      const { params } = JSON.parse(body) as { params: { method: string; args: unknown[] } };
      const [, , , model, method] = params.args as string[];
      if (model === 'product.packaging') asked.push(JSON.stringify(params.args[5]));
      if (model === 'product.packaging' && !pack) return { status: 200, text: JSON.stringify({ error: { data: { name: 'odoo.exceptions.AccessError', message: 'No' } } }) };
      const rows = answers[model!] ?? [];
      const fields = Object.fromEntries(rows.flatMap((r) => Object.keys(r)).map((k) => [k, {}]));
      return { status: 200, text: JSON.stringify({ result: params.method !== 'execute_kw' ? 2 : method === 'fields_get' ? fields : rows }) };
    };
    return new OdooConnector({ transport });
  };
  const unitsWith = async (boxes: number[], pack: object | null) => {
    for await (const { items } of connector(boxes, pack).syncCatalog(ctx, null)) return items[0]!.uomConversions.map((u) => `${u.uom} ${u.factor}`);
  };

  it('takes the box the item is packed in', async () => {
    expect(await unitsWith([25, 100], { name: 'Box', qty: 100 })).toEqual(['EA 1', 'BX 100']);
    expect(await unitsWith([25, 100], { name: 'Box of 25', qty: 25 })).toEqual(['EA 1', 'BX 25']);
  });

  it('calls none "the" box where the packing does not say, or this user may not read it', async () => {
    const neither = ['EA 1', 'BOX OF 25 25', 'BOX OF 100 100'];
    expect(await unitsWith([25, 100], { name: 'Case', qty: 100 })).toEqual(neither);
    expect(await unitsWith([25, 100], { name: 'Box', qty: 50 })).toEqual(neither);
    expect(await unitsWith([25, 100], null)).toEqual(neither);
  });

  it('does not take the only box for one that holds another number of this item', async () => {
    expect(await unitsWith([25], { name: 'Box', qty: 100 })).toEqual(['EA 1', 'BOX OF 25 25']);
    expect(await unitsWith([25], { name: 'Case', qty: 100 })).toEqual(['EA 1', 'BX 25']);
    expect(await unitsWith([25], null)).toEqual(['EA 1', 'BX 25']);
  });

  it('reads the packing of only the items it was asked about', async () => {
    const asked: string[] = [];
    const id = `${odooIdPrefix(ctx.credentials)}7`;
    await connector([25], { name: 'Box', qty: 25 }, asked).dryRun(ctx, { docType: 'ESTIMATE', erpCustomerId: '', lines: [{ erpItemId: id, uom: 'BX' }] } as unknown as DraftErpDocument);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('[["product_id","in",[7]]');
  });
});

describe('the Odoo address', () => {
  it('has to be on the public internet', async () => {
    for (const a of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '192.168.1.5', '100.100.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::']) {
      expect(isPublicAddress(a), a).toBe(false);
    }
    for (const a of ['8.8.8.8', '2606:4700::1111']) expect(isPublicAddress(a), a).toBe(true);
    const at = (url: string) => new OdooConnector().health({ tenantId: 't1', credentials: { url, database: 'd', login: 'l', apiKey: 'k' } });
    for (const url of ['https://127.0.0.1', 'https://localhost', 'https://[::1]:8069', 'https://169.254.169.254/latest']) {
      await expect(at(url), url).rejects.toMatchObject({ code: 'ODOO_ADDRESS' });
    }
  });
});
