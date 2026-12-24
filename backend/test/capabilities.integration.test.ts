import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WeeklyService } from '../src/modules/reports/weekly.service.js';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}, status = 201) => (await s.api('post', url, body).expect(status)).body;
const quoteFor = (n: number, qty = 200) => s.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${n}`, body: `Please quote\n${qty} ea 1/2-13 x 2 316 SS hex bolt\n` });

/** Past the rule that a sent quote never changes. */
const asAdmin = async (sql: string, id: string) => {
  const db = new pg.Client({ connectionString: s.adminDbUrl });
  await db.connect();
  await db.query('SET session_replication_role = replica');
  await db.query(sql, [id]);
  await db.end();
};

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,base_uom,list_price,standard_cost',
      'HB-316,A2-50,Hex Bolt 1/2-13 x 2 316 Stainless Steel,EA,0.71,0.45',
      'OLD-316,A2 50,Hex Bolt half inch,EA,0.70,0.45',
      'NC-1,,Lock Nut 3/8-16 Zinc,EA,0.20,',
      'NP-1,,Flat Washer 1/4 Zinc,EA,,0.01',
      'ODD-1,,Shop supplies,EA,5.00,2.00',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(() => s?.close());

it('lists what is wrong with the catalog, with examples', async () => {
  const { checks, items } = await get('/v1/catalog/check');
  const of = (kind: string) => checks.find((c: any) => c.kind === kind);
  expect(items).toBe(5);
  expect(of('same_part_number')).toMatchObject({ count: 1, examples: [{ text: 'A2 50', skus: ['HB-316', 'OLD-316'] }] });
  expect(of('no_price').examples[0].skus).toEqual(['NP-1']);
  expect(of('no_cost').examples[0].skus).toEqual(['NC-1']);
  expect(of('nothing_read').examples.flatMap((e: any) => e.skus)).toContain('ODD-1');
});

it('reads an item list from a file, and says when it is not one', async () => {
  const content = Buffer.from('\uFEFFsku,name\nX-1,"Bolt, long"\n').toString('base64');
  expect((await post('/v1/lists/as-csv', { name: 'items.csv', content })).csvText).toBe('sku,name\nX-1,"Bolt, long"');
  await post('/v1/lists/as-csv', { name: 'items.docx', content }, 400);
});

it('asks about a quantity far under what the customer usually takes', async () => {
  const [customer, item] = await inTenant(async (tx) => [await tx.customer.findFirstOrThrow(), await tx.catalogItem.findFirstOrThrow({ where: { sku: 'HB-316' } })] as const);
  await inTenant((tx) => tx.customerItemHistory.create({ data: { tenant_id: TENANT, customer_id: customer.id, catalog_item_id: item.id, order_count: 5, avg_qty: '2000' } }));
  const { version } = await quoteFor(1, 20);
  const odd = version.exceptions.find((e: any) => e.code === 'QTY_ANOMALY');
  expect(odd).toMatchObject({ severity: 'warning', message: 'They usually order about 2000. This asks for 20.' });
  await inTenant((tx) => tx.customerItemHistory.deleteMany());
});

it('counts results over the days asked for, and leaves unknown margins out of the average', async () => {
  const { quote, version } = await quoteFor(2);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  const { quote: old, version: oldV } = await quoteFor(3);
  await post(`/v1/quotes/${old.id}/submit`, { rowVersion: oldV.row_version });
  await asAdmin(`UPDATE quote_versions SET blended_margin = NULL WHERE quotation_id = $1`, old.id);
  const all = await get('/v1/reports/executive');
  expect(all).toMatchObject({ rfqCount: 3, approvedOrSentCount: 2, totalSentValue: '284.00' });
  expect(all.avgBlendedMargin).toBeCloseTo(0.3662, 3);
  await asAdmin(`UPDATE quote_versions SET approved_at = now() - interval '60 days' WHERE quotation_id = $1`, old.id);
  await asAdmin(`UPDATE rfqs SET received_at = now() - interval '60 days' WHERE id = $1`, old.rfq_id);
  expect(await get('/v1/reports/executive?days=30')).toMatchObject({ rfqCount: 2, approvedOrSentCount: 1, totalSentValue: '142.00' });
});

it('writes the confirmation of an approved order from what was agreed', async () => {
  const { quote, version } = await quoteFor(4);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  const known = new Set((await get('/v1/orders')).items.map((o: any) => o.id));
  await s.sendMail({ from: 'Pat <pat@buyerco.test>', subject: 'Purchase Order PO-77', body: `Purchase order PO-77 for quote ${quote.quote_number}. List attached.`,
    attachments: [{ name: 'po.csv', content: 'Description,Qty,UOM,Unit Price\nHex Bolt 1/2-13 x 2 316 Stainless Steel,200,EA,0.71\n' }] });
  let order: any;
  for (let i = 0; i < 100 && !order; i++) {
    await new Promise((r) => setTimeout(r, 100));
    order = (await get('/v1/orders')).items.find((o: any) => !known.has(o.id));
  }
  expect(order.customer.name).toBe((await get(`/v1/orders/${order.id}`)).customer.name);
  expect(order.customer.name).toMatch(/\w/);
  await s.api('get', `/v1/orders/${order.id}/confirmation`).expect(409);
  for (const d of (await get(`/v1/orders/${order.id}`)).differences) if (!d.resolved_at) await post(`/v1/orders/${order.id}/resolve`, { diffId: d.id, resolution: d.data?.needsChoice ? 'remove_line' : 'accept_po' });
  await post(`/v1/orders/${order.id}/approve`);
  const mail = await get(`/v1/orders/${order.id}/confirmation`);
  expect(mail.to).toBe('pat@buyerco.test');
  expect(mail.subject).toContain('PO-77');
  expect(mail.body).toContain('200 EA  HB-316  Hex Bolt 1/2-13 x 2 316 Stainless Steel at $0.71, $142.00');
  expect(mail.body.match(/^- /gm)).toHaveLength(1);
  expect(mail.body).toContain('Total before tax: $142.00');
});

it('emails managers once each Monday morning, unless the workspace turned it off', async () => {
  const mail = s.get(SystemMailService);
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  mail.send = async (to, subject, text) => (sent.push({ to, subject, text }), true);
  Object.defineProperty(mail, 'configured', { get: () => true });
  const weekly = s.get(WeeklyService);
  // 8 in the morning in New York, where the workspace is.
  const monday = new Date('2027-01-04T13:05:00Z');
  await weekly.runFor(TENANT, new Date('2027-01-04T11:00:00Z'));
  await weekly.runFor(TENANT, new Date('2027-01-05T13:05:00Z'));
  expect(sent).toHaveLength(0);
  await Promise.all([weekly.runFor(TENANT, monday), weekly.runFor(TENANT, monday)]);
  await weekly.runFor(TENANT, new Date('2027-01-04T15:05:00Z'));
  expect(sent.map((m) => m.to)).toEqual(['admin@acme.test']);
  expect(sent[0]!.text).toMatch(/requests? came in/);

  await s.api('patch', '/v1/settings', { weeklyEmail: false }).expect(200);
  await weekly.runFor(TENANT, new Date('2027-01-11T13:05:00Z'));
  expect(sent).toHaveLength(1);
});
