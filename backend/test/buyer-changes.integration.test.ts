import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

let s: Stack;
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}, status = 201) => (await s.api('post', url, body).expect(status)).body;
const BOLTS = '200 ea 1/2-13 x 2 316 SS hex bolt';
let n = 0;

/** An approved quote for bolts and washers. */
const quoted = async () => {
  const q = await s.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${++n}`, body: `Please quote\n${BOLTS}\n50 ea 3/8 flat washer zinc\n` });
  const { version } = await post(`/v1/quotes/${q.quote.id}/submit`, { rowVersion: q.version.row_version });
  expect(version.status).toBe('approved');
  return q.quote;
};
const answered = async (quote: { quote_number: string }, body: string) => {
  const known = new Set((await get('/v1/rfqs?tab=all')).items.map((r: any) => r.id));
  await s.deliver({ from: 'Pat <pat@buyerco.test>', subject: `Re: ${quote.quote_number}`, body });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const row = (await get('/v1/rfqs?tab=all')).items.find((r: any) => !known.has(r.id));
    if (row && ['needs_attention', 'drafted', 'failed'].includes(row.status)) return row;
  }
  throw new Error(`Nothing became of "${body}"`);
};
const linesOf = (version: any) => version.lines.map((l: any) => `${Number(l.qty)} ${l.sku_snapshot}`);

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,base_uom,list_price,standard_cost',
      'HB-316,A2-50,Hex Bolt 1/2-13 x 2 316 Stainless Steel,EA,0.71,0.45',
      'FW-38,,Flat Washer 3/8 Zinc,EA,0.10,0.04',
      'LN-38,LN38Z,Lock Nut 3/8-16 Zinc,EA,0.20,0.08',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(() => s?.close());

it('puts the changes a buyer asks for into a new version, once the rep agrees', async () => {
  const quote = await quoted();
  const row = await answered(quote, 'Can you do 300 instead of 200?\nPlease remove line 2.\nAlso add 75 ea 3/8-16 lock nut zinc');
  expect(row).toMatchObject({ status: 'needs_attention', quotationId: null, customerName: 'BuyerCo', changeCount: 3, aboutQuote: quote.quote_number });
  const { rfq, about } = await get(`/v1/rfqs/${row.id}`);
  expect(about).toMatchObject({ quotationId: quote.id, quoteNumber: quote.quote_number, rfqId: quote.rfq_id });
  expect(rfq.header.changes.map((c: any) => [c.action, c.lineNo, c.qty])).toEqual([['quantity', 1, '300'], ['remove', 2, null], ['add', null, '75']]);
  // Nothing has happened to the quote yet.
  expect((await get(`/v1/quotes/${quote.id}`)).version.version).toBe(1);

  const { version } = await post(`/v1/rfqs/${row.id}/apply-changes`);
  expect(version).toMatchObject({ version: 2, status: 'in_review' });
  expect(linesOf(version)).toEqual(['300 HB-316', '75 LN-38']);
  expect(Number(version.total)).toBe(228);
  expect(linesOf((await get(`/v1/quotes/${quote.id}/versions/1`)).version)).toEqual(['200 HB-316', '50 FW-38']);
  expect((await get(`/v1/rfqs/${row.id}`)).rfq.status).toBe('closed');
  await post(`/v1/rfqs/${row.id}/apply-changes`, {}, 409);
  expect((await get(`/v1/quotes/${quote.id}`)).version.version).toBe(2);
});

it('applies them once when the button is pressed twice', async () => {
  const quote = await quoted();
  const row = await answered(quote, 'Also add 75 ea 3/8-16 lock nut zinc');
  const both = await Promise.all([1, 2].map(() => s.api('post', `/v1/rfqs/${row.id}/apply-changes`)));
  expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  const { version } = await get(`/v1/quotes/${quote.id}`);
  expect(version.version).toBe(2);
  expect(version.lines).toHaveLength(3);
});

it('changes nothing when the line is no longer what the buyer answered to', async () => {
  const quote = await quoted();
  const row = await answered(quote, 'Can you do 300 instead of 200?\nAlso add 75 ea 3/8-16 lock nut zinc');
  const { version } = await post(`/v1/quotes/${quote.id}/new-version`);
  await s.api('delete', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}`, { rowVersion: version.row_version }).expect(200);
  const refused = await post(`/v1/rfqs/${row.id}/apply-changes`, {}, 409);
  expect(refused.error?.message ?? refused.message).toContain('Line 1');
  expect(linesOf((await get(`/v1/quotes/${quote.id}`)).version)).toEqual(['50 FW-38']);
  expect((await get(`/v1/rfqs/${row.id}`)).rfq.status).toBe('needs_attention');
});

it('makes no empty quote of an answer that asks for no items', async () => {
  const quote = await quoted();
  const row = await answered(quote, 'Thanks. What is the lead time?');
  expect(row).toMatchObject({ status: 'needs_attention', quotationId: null, changeCount: 0 });
  await post(`/v1/rfqs/${row.id}/apply-changes`, {}, 409);
  await post(`/v1/rfqs/${row.id}/close`);
});

it('makes a quote of its own from a new request in an old thread, or when the rep wants one', async () => {
  const quote = await quoted();
  expect((await answered(quote, `Please also quote\n${BOLTS}`)).quotationId).toBeTruthy();

  const row = await answered(quote, 'Also add 75 ea 3/8-16 lock nut zinc');
  await post(`/v1/rfqs/${row.id}/quote-separately`);
  let own: any;
  for (let i = 0; i < 100 && !own?.quote; i++) {
    await new Promise((r) => setTimeout(r, 100));
    own = await get(`/v1/rfqs/${row.id}`);
  }
  expect(own.quote.version.lines).toHaveLength(1);
  expect(own.quote.quotation.id).not.toBe(quote.id);
  await post(`/v1/rfqs/${row.id}/quote-separately`, {}, 409);
  expect((await get(`/v1/quotes/${quote.id}`)).version.version).toBe(1);
});
