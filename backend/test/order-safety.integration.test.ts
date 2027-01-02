import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** What a purchase order may be tied to, and that none is forgotten on its way to the ERP. */
let s: Stack;
let buyerCo: string;
const PAT = 'Pat <pat@buyerco.test>';
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}) => (await s.api('post', url, body).expect(201)).body;
const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => s.get<TenancyService>(TenancyService).withTenant(TENANT, work);

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,BX,50,10.00,6.00',
      'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,BX,50,14.00,8.00',
    ].join('\n'),
  );
  buyerCo = await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  await s.addCustomer({ erpId: 'C-2', name: 'OtherCo', domain: 'otherco.test' });
});
afterAll(() => s?.close());

type Diff = { id: string; kind: string; severity: string; message: string; resolved_at: string | null; order_line_id: string | null; data: any };

/** Prices the first line, approves the quote, and says it was sent. */
const price = async (quoteId: string, unitPrice: string) => {
  const { version } = await get(`/v1/quotes/${quoteId}`);
  const line = version.lines[0];
  const typed = (await s.api('patch', `/v1/quotes/${quoteId}/lines/${line.id}`, { rowVersion: version.row_version, unitPrice, manualPriceReason: 'agreed' }).expect(200)).body;
  const done = await post(`/v1/quotes/${quoteId}/submit`, { rowVersion: typed.version.row_version });
  expect(done.version.status).toBe('approved');
  return done;
};
const quoted = async (subject: string, unitPrice = '10.00', body = 'Please quote\n100 EA HB-304\n') => {
  const { quote } = await s.quoteFor({ from: PAT, subject, body });
  await price(quote.id, unitPrice);
  await post(`/v1/quotes/${quote.id}/mark-sent`);
  return { id: quote.id as string, number: quote.quote_number as string };
};
const orderFrom = async (from: string, po: string, quoteNumber: string, rows: string[]) => {
  const known = new Set((await get('/v1/orders')).items.map((o: any) => o.id));
  await s.sendMail({
    from,
    subject: `Purchase Order ${po}`,
    body: `Purchase order ${po} for quote ${quoteNumber}. See the attached.`,
    attachments: [{ name: 'po.csv', content: ['Part Number,Description,Qty,Unit,Unit Price', ...rows].join('\n') }],
  });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const found = (await get('/v1/orders')).items.find((o: any) => !known.has(o.id));
    if (found) return found.id as string;
  }
  throw new Error(`${po} did not become an order`);
};
const open = async (orderId: string): Promise<Diff[]> => (await get(`/v1/orders/${orderId}`)).differences.filter((d: Diff) => !d.resolved_at);
/** The mock model reads the sentence of the email as a line too. A person would take it out. */
const dropSentence = async (orderId: string) => {
  const order = await get(`/v1/orders/${orderId}`);
  for (const d of await open(orderId)) {
    const line = order.lines.find((l: any) => l.id === d.order_line_id);
    if (line?.raw_text.startsWith('Purchase order')) await post(`/v1/orders/${orderId}/resolve`, { diffId: d.id, resolution: 'remove_line' });
  }
};

it('ties an order to the version the buyer had, not to the one being prepared', async () => {
  const q = await quoted('Bolts');
  await post(`/v1/quotes/${q.id}/new-version`);
  const id = await orderFrom(PAT, 'PO-1', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  await dropSentence(id);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ quote_version: 1 });
  expect((await open(id)).map((d) => [d.kind, d.severity])).toEqual([['NEWER_VERSION', 'warning']]);

  // The new version is approved while the order waits. Which of the two was ordered is a person's call.
  await price(q.id, '12.00');
  const refused = await s.api('post', `/v1/orders/${id}/approve`).expect(400);
  expect(refused.body.error.message).toMatch(/difference/i);
  const [newer] = await open(id);
  expect(newer).toMatchObject({ kind: 'NEWER_VERSION', severity: 'critical', data: { version: 2 } });
  expect(newer!.message).toContain('version 2');

  await post(`/v1/orders/${id}/link`, { quotationId: q.id, version: 2 });
  expect((await open(id)).map((d) => d.kind)).toEqual(['PRICE_BELOW_QUOTE']);
  await post(`/v1/orders/${id}/link`, { quotationId: q.id, version: 1 });
  const again = (await open(id)).find((d) => d.kind === 'NEWER_VERSION')!;
  await post(`/v1/orders/${id}/resolve`, { diffId: again.id, resolution: 'keep_quote' });
  await post(`/v1/orders/${id}/approve`);
  expect((await get(`/v1/orders/${id}/confirmation`)).body).toContain('at $10.00, $1,000.00');
});

it('does not give one customer the quote of another', async () => {
  const q = await quoted('Their own price', '9.00');
  const id = await orderFrom('Sam <sam@otherco.test>', 'PO-2', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,']);
  await dropSentence(id);
  const order = await get(`/v1/orders/${id}`);
  expect(order).toMatchObject({ quote_id: null, customer: { name: 'OtherCo' }, sender: { address: 'sam@otherco.test' } });
  const [d] = await open(id);
  expect(d).toMatchObject({ kind: 'QUOTE_NOT_THEIRS', severity: 'critical' });
  expect(d!.message).toContain(q.number);
  expect(d!.message).toContain('BuyerCo');
  await s.api('post', `/v1/orders/${id}/approve`).expect(400);
  await s.api('post', `/v1/orders/${id}/link`, { quotationId: q.id }).expect(400);
  expect((await get(`/v1/orders/${id}/quotes`)).items).toEqual([]);
  expect((await get(`/v1/quotes/${q.id}`)).quotation.outcome).toBeNull();
});

it('leaves it to a person when an unknown sender names a quote, and keeps its follow-ups', async () => {
  const q = await quoted('For a stranger');
  const planned = () => inTenant((tx) => tx.followup.count({ where: { quotation_id: q.id, status: { not: 'cancelled' } } }));
  const before = await planned();
  expect(before).toBeGreaterThan(0);
  const id = await orderFrom('X <x@stranger.test>', 'PO-3', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ quote_id: null, customer: null });
  expect((await open(id)).map((d) => d.kind)).toContain('QUOTE_NOT_THEIRS');
  expect(await planned()).toBe(before);

  expect((await get(`/v1/orders/${id}/quotes`)).items).toContainEqual({ id: q.id, quoteNumber: q.number, customerName: 'BuyerCo' });

  // They know the person: linking it is a decision, and gives the order its customer.
  await post(`/v1/orders/${id}/link`, { quotationId: q.id });
  await dropSentence(id);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ customer_id: buyerCo, quote_version: 1 });
  expect(await open(id)).toEqual([]);
});

it('makes an order when the buyer accepts a newer version online, and holds the older purchase order', async () => {
  const q = await quoted('Two ways to order');
  const po = await orderFrom(PAT, 'PO-4', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  await post(`/v1/quotes/${q.id}/new-version`);
  await price(q.id, '12.00');
  const { token } = await post(`/v1/quotes/${q.id}/buyer-link`);
  await request(s.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);
  const orders = (await get('/v1/orders')).items.filter((o: any) => o.quote_id === q.id);
  expect(orders.map((o: any) => [o.quote_version, o.status]).sort()).toEqual([[1, 'pending_review'], [2, 'pending_review']]);
  expect((await open(po)).find((d) => d.kind === 'ACCEPTED_ONLINE')).toMatchObject({ severity: 'critical' });
});

it('says when a quoted line without a catalog item was not ordered, and lets a person match one that was', async () => {
  const { quote } = await s.quoteFor({ from: PAT, subject: 'With a special', body: 'Please quote\n100 EA HB-304\n' });
  const full = await get(`/v1/quotes/${quote.id}`);
  const added = await post(`/v1/quotes/${quote.id}/lines`, { rowVersion: full.version.row_version, rawBuyerText: 'Cut keystock to 14 inch', qty: '5', uom: 'EA', unitPrice: '20.00' });
  expect(added.version.lines).toHaveLength(2);
  await price(quote.id, '10.00');
  await post(`/v1/quotes/${quote.id}/mark-sent`);
  const bolt = 'HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00';

  const without = await orderFrom(PAT, 'PO-5', quote.quote_number, [bolt]);
  await dropSentence(without);
  expect((await open(without)).map((d) => d.message)).toEqual(['Cut keystock to 14 inch was quoted but not ordered']);

  const withIt = await orderFrom(PAT, 'PO-6', quote.quote_number, [bolt, ',keystock cut 14in,5,EA,20.00']);
  await dropSentence(withIt);
  const choice = (await open(withIt)).find((d) => d.data?.needsChoice)!;
  expect(choice.data.quoteLines).toEqual([{ quoteLineId: expect.any(String), text: 'Cut keystock to 14 inch' }]);
  await post(`/v1/orders/${withIt}/resolve`, { diffId: choice.id, quoteLineId: choice.data.quoteLines[0].quoteLineId });
  expect(await open(withIt)).toEqual([]);
  const seen = await get(`/v1/orders/${withIt}`);
  expect(seen.total).toBe('1100.00');
  expect(seen.lines.map((l: any) => l.amount)).toEqual(['1000.00', '100.00', null]);
  expect(seen.lines[0]).toMatchObject({ sku: 'HB-304', price: '10' });
  await post(`/v1/orders/${withIt}/approve`);
  expect((await get(`/v1/orders/${withIt}/confirmation`)).body).toContain('5 EA  Cut keystock to 14 inch at $20.00, $100.00');
});

it('keeps an approved order on the list until it is in the ERP', async () => {
  const q = await quoted('To the ERP');
  const id = await orderFrom(PAT, 'PO-7', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  await dropSentence(id);
  await post(`/v1/orders/${id}/approve`);
  const waiting = async () => (await get('/v1/orders?status=open')).items.map((o: any) => o.id);
  expect(await waiting()).toContain(id);

  // Handed over as a file: a person enters it, so it is no longer waiting here.
  expect((await post(`/v1/orders/${id}/write`)).status).toBe('EXPORTED');
  expect(await waiting()).not.toContain(id);

  const second = await orderFrom(PAT, 'PO-8', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  await dropSentence(second);
  await post(`/v1/orders/${second}/approve`);
  await post(`/v1/orders/${second}/entered`);
  expect(await get(`/v1/orders/${second}`)).toMatchObject({ status: 'written' });
  expect(await waiting()).not.toContain(second);
});

it('looks at an order as it is when it is approved, also when it is being changed at that moment', async () => {
  const q = await quoted('At the same time');
  const id = await orderFrom(PAT, 'PO-9', q.number, ['HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,100,EA,10.00']);
  await dropSentence(id);
  let approving!: Promise<number>;
  await inTenant(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM inbound_orders WHERE id = ${id}::uuid FOR UPDATE`;
    await tx.inboundOrderLine.updateMany({ where: { order_id: id }, data: { catalog_item_id: null } });
    approving = s.api('post', `/v1/orders/${id}/approve`).then((res) => res.status);
    await new Promise((r) => setTimeout(r, 1000));
  });
  expect(await approving).toBe(400);
  expect((await get(`/v1/orders/${id}`)).status).toBe('pending_review');
});
