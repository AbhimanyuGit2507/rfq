import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

/** What a person can put right on a purchase order that was read or matched wrongly. */
let s: Stack;
const PAT = 'Pat <pat@buyerco.test>';
const A = 'HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel';
const B = 'HB-316,Hex Bolt 1/2-13 x 2 316 Stainless Steel';
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}) => (await s.api('post', url, body).expect(201)).body;

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EACH,BOX,50,10.00,6.00',
      'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EACH,BOX,50,14.00,8.00',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(() => s?.close());

type Diff = { id: string; kind: string; severity: string; message: string; resolved_at: string | null; resolution: string | null; order_line_id: string | null; data: any };

const quoted = async (subject: string, body = 'Please quote RFQ-77\n100 EA HB-304\n') => {
  const { quote } = await s.quoteFor({ from: PAT, subject, body });
  const { version } = await get(`/v1/quotes/${quote.id}`);
  const line = version.lines[0];
  const typed = (await s.api('patch', `/v1/quotes/${quote.id}/lines/${line.id}`, { rowVersion: version.row_version, unitPrice: '10.00', manualPriceReason: 'agreed' }).expect(200)).body;
  const done = await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: typed.version.row_version });
  expect(done.version.status).toBe('approved');
  await post(`/v1/quotes/${quote.id}/mark-sent`);
  return { id: quote.id as string, number: quote.quote_number as string };
};
const sheet = (rows: string[]) => [{ name: 'po.csv', content: ['Part Number,Description,Qty,Unit,Unit Price', ...rows].join('\n') }];
const orderFrom = async (subject: string, body: string, rows: string[], attachments: Array<{ name: string; content: string | Buffer }> = sheet(rows)) => {
  const known = new Set((await get('/v1/orders')).items.map((o: any) => o.id));
  await s.sendMail({ from: PAT, subject, body, attachments });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const found = (await get('/v1/orders')).items.find((o: any) => !known.has(o.id));
    if (found) {
      // The mock model reads the sentence of the email as a line too. A person would take it out.
      const order = await get(`/v1/orders/${found.id}`);
      for (const d of order.differences as Diff[]) {
        const line = order.lines.find((l: any) => l.id === d.order_line_id);
        if (!d.resolved_at && line?.raw_text.startsWith('Purchase order')) await post(`/v1/orders/${found.id}/resolve`, { diffId: d.id, resolution: 'remove_line' });
      }
      return found.id as string;
    }
  }
  throw new Error(`${subject} did not become an order`);
};
const po = (n: string, q: string, rows: string[]) => orderFrom(`Purchase Order ${n}`, `Purchase order ${n} for quote ${q}. See the attached.`, rows);
const open = async (id: string): Promise<Diff[]> => (await get(`/v1/orders/${id}`)).differences.filter((d: Diff) => !d.resolved_at);
const lineOf = async (id: string, sku: string) => (await get(`/v1/orders/${id}`)).lines.filter((l: any) => l.sku === sku);

it('asks about every line of an item that was not quoted, and approves only what can be written', async () => {
  const q = await quoted('Bolts');
  const id = await po('PO-10', q.number, [`${A},100,EA,10.00`, `${B},10,EA,`, `${B},20,EA,`]);
  const extra = (await open(id)).filter((d) => d.kind === 'NEW_LINE');
  expect(extra).toHaveLength(2);

  // Added without any price: it could never be written, so it cannot be approved either.
  for (const d of extra) await post(`/v1/orders/${id}/resolve`, { diffId: d.id, resolution: 'accept_po' });
  const refused = await s.api('post', `/v1/orders/${id}/approve`).expect(400);
  expect(refused.body.error.message).toMatch(/not quoted|no PO price/i);
  expect((await get(`/v1/orders/${id}`)).problems).toHaveLength(2);

  // The answer can be given again.
  for (const d of extra) {
    await post(`/v1/orders/${id}/reconsider`, { diffId: d.id });
    const again = (await open(id)).find((x) => x.order_line_id === d.order_line_id && x.kind === 'NEW_LINE')!;
    await post(`/v1/orders/${id}/resolve`, { diffId: again.id, resolution: 'remove_line' });
  }
  await post(`/v1/orders/${id}/approve`);
  expect((await get(`/v1/orders/${id}/confirmation`)).body).toContain('$1,000.00');
});

it('lets a person say the quantity and unit that could not be read, or keep the quoted one', async () => {
  const q = await quoted('Unreadable');
  const id = await po('PO-11', q.number, [`${A},2,PALLET,10.00`]);
  const [unread] = (await open(id)).filter((d) => d.kind === 'QTY_CHANGED');
  expect(unread).toMatchObject({ severity: 'critical', data: { orderQty: null } });
  await s.api('post', `/v1/orders/${id}/resolve`, { diffId: unread!.id, resolution: 'accept_po' }).expect(400);
  await post(`/v1/orders/${id}/resolve`, { diffId: unread!.id, resolution: 'keep_quote' });
  expect((await get(`/v1/orders/${id}`)).lines.find((l: any) => l.sku === 'HB-304')).toMatchObject({ priceQty: '100', amount: '1000.00' });

  const [line] = await lineOf(id, 'HB-304');
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '-1' }).expect(400);
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '2', uom: 'crate' }).expect(400);
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '2', uom: 'box' }).expect(200);
  // What was answered about the line as it stood before no longer counts.
  const after = await get(`/v1/orders/${id}`);
  expect(after.lines.find((l: any) => l.id === line.id)).toMatchObject({ qty: '2', priceQty: '2', amount: '1000.00' });
  expect(after.differences.filter((d: Diff) => d.kind === 'QTY_CHANGED')).toEqual([]);
});

it('lets a person correct the item of a line, also after approval', async () => {
  const q = await quoted('Wrong item');
  const id = await po('PO-12', q.number, [`${B},100,EA,`]);
  expect((await open(id)).map((d) => d.kind).sort()).toEqual(['MISSING_LINE', 'NEW_LINE']);
  const [line] = await lineOf(id, 'HB-316');
  const item = (await get('/v1/catalog/search?q=HB-304')).items.find((i: any) => i.sku === 'HB-304');
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { catalogItemId: item.id }).expect(200);
  expect(await open(id)).toEqual([]);
  await post(`/v1/orders/${id}/approve`);

  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '60' }).expect(200);
  expect((await get(`/v1/orders/${id}`)).status).toBe('pending_review');
  expect((await open(id)).map((d) => d.kind)).toEqual(['QTY_CHANGED']);
});

it('forgets answers that were about another version', async () => {
  const q = await quoted('Versions');
  const id = await po('PO-13', q.number, [`${A},100,EA,9.00`]);
  const [low] = (await open(id)).filter((d) => d.kind === 'PRICE_BELOW_QUOTE');
  await post(`/v1/orders/${id}/resolve`, { diffId: low!.id, resolution: 'accept_po' });
  await post(`/v1/quotes/${q.id}/new-version`);
  const { version } = await get(`/v1/quotes/${q.id}`);
  const typed = (await s.api('patch', `/v1/quotes/${q.id}/lines/${version.lines[0].id}`, { rowVersion: version.row_version, unitPrice: '12.00', manualPriceReason: 'steel' }).expect(200)).body;
  await post(`/v1/quotes/${q.id}/submit`, { rowVersion: typed.version.row_version });
  await post(`/v1/orders/${id}/link`, { quotationId: q.id, version: 2 });
  const order = await get(`/v1/orders/${id}`);
  // Agreeing to 9.00 instead of 10.00 is not agreeing to 9.00 instead of 12.00.
  expect(order.differences.filter((d: Diff) => d.kind === 'PRICE_BELOW_QUOTE')).toMatchObject([{ resolved_at: null }]);
  expect(order.lines.find((l: any) => l.sku === 'HB-304').price).toBe('12');
});

it('says when the quote was found by its items, and lets a person choose another', async () => {
  const first = await quoted('Twin one');
  const second = await quoted('Twin two');
  const id = await orderFrom('Purchase Order PO-14', 'Purchase order PO-14. See the attached.', [`${A},100,EA,10.00`]);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ linkedQuote: { quote_number: second.number }, quoteGuessed: true });
  await post(`/v1/orders/${id}/link`, { quotationId: first.id });
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ linkedQuote: { quote_number: first.number }, quoteGuessed: false });
});

it('corrects the PO number and the address', async () => {
  const q = await quoted('Details');
  const id = await po('PO-15', q.number, [`${A},100,EA,10.00`]);
  await s.api('patch', `/v1/orders/${id}`, { buyerPoNumber: 'PO-10', shipTo: '1 Dock Rd, Akron OH' }).expect(200);
  const order = await get(`/v1/orders/${id}`);
  expect(order).toMatchObject({ buyer_po_number: 'PO-10', shipTo: '1 Dock Rd, Akron OH' });
  expect((await open(id)).map((d) => d.kind)).toContain('DUPLICATE_PO');
});

it('cancels an order, and takes it back', async () => {
  const q = await quoted('Cancelled');
  const id = await po('PO-16', q.number, [`${A},100,EA,10.00`]);
  await post(`/v1/orders/${id}/approve`);
  expect((await get(`/v1/quotes/${q.id}`)).quotation.outcome).toBe('won');
  await post(`/v1/orders/${id}/cancel`);
  expect((await get(`/v1/orders/${id}`)).status).toBe('cancelled');
  expect((await get(`/v1/quotes/${q.id}`)).quotation.outcome).toBeNull();
  expect((await get('/v1/orders?status=open')).items.map((o: any) => o.id)).not.toContain(id);
  await s.api('post', `/v1/orders/${id}/write`).expect(409);
  await post(`/v1/orders/${id}/reopen`);
  expect((await get(`/v1/orders/${id}`)).status).toBe('pending_review');
});

it('cannot cancel an order that may be in the ERP', async () => {
  const q = await quoted('Written');
  const id = await po('PO-17', q.number, [`${A},100,EA,10.00`]);
  await post(`/v1/orders/${id}/approve`);
  await post(`/v1/orders/${id}/write`);
  const res = await s.api('post', `/v1/orders/${id}/cancel`).expect(409);
  expect(res.body.error.message).toMatch(/ERP/);
});

it('turns a request that was taken for an order into a quote', async () => {
  const q = await quoted('Misread');
  const id = await po('PO-18', q.number, [`${A},25,EA,`]);
  const { rfq_id } = await get(`/v1/orders/${id}`);
  await post(`/v1/rfqs/${rfq_id}/quote-instead`);
  await s.api('get', `/v1/orders/${id}`).expect(404);
  let detail: any;
  for (let i = 0; i < 100 && !detail?.quote; i++) {
    await new Promise((r) => setTimeout(r, 200));
    detail = await get(`/v1/rfqs/${rfq_id}`);
  }
  expect(detail.rfq.intent).toBe('NEW_RFQ');
  expect(detail.quote.version.lines.some((l: any) => l.sku_snapshot === 'HB-304' && Number(l.qty) === 25)).toBe(true);
});

it('lists a purchase order as an order and not as a request to review', async () => {
  const q = await quoted('Listed');
  const id = await po('PO-19', q.number, [`${A},100,EA,10.00`]);
  const { rfq_id } = await get(`/v1/orders/${id}`);
  expect((await get('/v1/rfqs?tab=to_review&limit=100')).items.map((r: any) => r.id)).not.toContain(rfq_id);
  expect((await get('/v1/rfqs?tab=all&limit=100')).items.find((r: any) => r.id === rfq_id)).toMatchObject({ orderId: id });
  expect(await get(`/v1/rfqs/${rfq_id}`)).toMatchObject({ orderId: id });
});

it('reads the number, the quote and the address from the sheet of the order', async () => {
  const q = await quoted('In the file');
  const file = ['PURCHASE ORDER,,,,', 'PO # 88123,,,,', `Your quote ${q.number},,,,`, '"Ship to: 9 Mill St, Dayton OH",,,,', ',,,,', 'Part Number,Description,Qty,Unit,Unit Price', `${A},100,EA,10.00`].join('\n');
  const id = await orderFrom('PO attached', 'Our order is attached. Thank you.', [], [{ name: 'order.csv', content: file }]);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ linkedQuote: { quote_number: q.number }, quoteGuessed: false, buyer_po_number: '88123', shipTo: '9 Mill St, Dayton OH' });
});

it('keeps the request number of the buyer apart from their PO number when they accept online', async () => {
  const q = await quoted('Accept online');
  const { token } = await post(`/v1/quotes/${q.id}/buyer-link`);
  await request(s.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);
  const order = (await get('/v1/orders')).items.find((o: any) => o.quote_id === q.id);
  expect(order.buyer_po_number).toBeNull();
  expect(order.header.buyerReference).toBeNull();
  expect(order.header.requestReference).toBe('RFQ-77');
  await s.api('patch', `/v1/orders/${order.id}`, { buyerPoNumber: '555' }).expect(200);
  expect((await get(`/v1/orders/${order.id}`)).buyer_po_number).toBe('555');
});

const LINE = [`${A},100,EA,10.00`];
const acceptOnline = async (quoteId: string) => {
  const { token } = await post(`/v1/quotes/${quoteId}/buyer-link`);
  await request(s.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);
  return (await get('/v1/orders')).items.find((o: any) => o.quote_id === quoteId).id as string;
};
const statusOf = async (id: string) => (await get(`/v1/orders/${id}`)).status;
const outcomeOf = async (quoteId: string) => (await get(`/v1/quotes/${quoteId}`)).quotation.outcome;

it('gives back the online acceptance when the purchase order that replaced it goes away', async () => {
  const q = await quoted('Accepted first');
  const accepted = await acceptOnline(q.id);
  const id = await po('PO-20', q.number, LINE);
  expect(await statusOf(accepted)).toBe('cancelled');
  await post(`/v1/orders/${id}/approve`);

  await post(`/v1/orders/${id}/cancel`);
  expect(await statusOf(accepted)).toBe('pending_review');
  expect(await outcomeOf(q.id)).toBe('won');

  // The other way round as well: one sale is never open twice.
  await post(`/v1/orders/${id}/reopen`);
  expect(await statusOf(accepted)).toBe('cancelled');

  // It was meant for another quote.
  const other = await quoted('The other one');
  await post(`/v1/orders/${id}/link`, { quotationId: other.id });
  expect(await statusOf(accepted)).toBe('pending_review');

  await post(`/v1/orders/${id}/link`, { quotationId: q.id });
  expect(await statusOf(accepted)).toBe('cancelled');
  const { rfq_id } = await get(`/v1/orders/${id}`);
  await s.api('post', `/v1/rfqs/${rfq_id}/quote-instead`).expect((r) => expect(r.status).toBeLessThan(300));
  expect(await statusOf(accepted)).toBe('pending_review');
});

it('does not give back an acceptance of figures that were replaced since, or one a person cancelled', async () => {
  const q = await quoted('Replaced since');
  const accepted = await acceptOnline(q.id);
  const id = await po('PO-21', q.number, LINE);
  await post(`/v1/quotes/${q.id}/new-version`);
  await post(`/v1/orders/${id}/cancel`);
  expect(await statusOf(accepted)).toBe('cancelled');

  const by = await quoted('By hand');
  const gone = await acceptOnline(by.id);
  await post(`/v1/orders/${gone}/cancel`);
  const second = await po('PO-22', by.number, LINE);
  await post(`/v1/orders/${second}/cancel`);
  expect(await statusOf(gone)).toBe('cancelled');
});

it('warns about the same purchase order also when the other one came later and was approved', async () => {
  const q = await quoted('Sent twice');
  const first = await po('PO-23', q.number, LINE);
  const second = await orderFrom('Purchase Order PO-23', `Purchase order PO-23 for quote ${q.number}. Sent once more, see the attached.`, LINE);
  await post(`/v1/orders/${first}/cancel`);
  await post(`/v1/orders/${second}/approve`).catch(async () => {
    for (const d of await open(second)) await post(`/v1/orders/${second}/resolve`, { diffId: d.id, resolution: 'second_order' });
    await post(`/v1/orders/${second}/approve`);
  });
  await post(`/v1/orders/${first}/reopen`);
  expect((await open(first)).map((d) => d.kind)).toEqual(['DUPLICATE_PO']);
  await s.api('post', `/v1/orders/${first}/approve`).expect(400);
});

it('counts a quote as won only while its order is approved', async () => {
  const q = await quoted('Won or not');
  const id = await po('PO-24', q.number, LINE);
  await post(`/v1/orders/${id}/approve`);
  expect(await outcomeOf(q.id)).toBe('won');
  const [line] = await lineOf(id, 'HB-304');
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '90' }).expect(200);
  await post(`/v1/orders/${id}/cancel`);
  expect(await outcomeOf(q.id)).toBeNull();
});

it('puts an order that was changed after its file was saved back on the list, and says so', async () => {
  const q = await quoted('Saved as a file');
  const id = await po('PO-25', q.number, LINE);
  await post(`/v1/orders/${id}/approve`);
  expect((await post(`/v1/orders/${id}/write`)).status).toBe('EXPORTED');
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ fileOutdated: false });
  const waiting = async () => (await get('/v1/orders?status=open')).items.map((o: any) => o.id);
  expect(await waiting()).not.toContain(id);

  const [line] = await lineOf(id, 'HB-304');
  await s.api('patch', `/v1/orders/${id}/lines/${line.id}`, { qty: '90' }).expect(200);
  for (const d of await open(id)) await post(`/v1/orders/${id}/resolve`, { diffId: d.id, resolution: 'accept_po' });
  await post(`/v1/orders/${id}/approve`);
  expect(await waiting()).toContain(id);
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ fileOutdated: true });

  expect((await post(`/v1/orders/${id}/write`)).status).toBe('EXPORTED');
  expect(await get(`/v1/orders/${id}`)).toMatchObject({ fileOutdated: false });
  expect(await waiting()).not.toContain(id);
});
