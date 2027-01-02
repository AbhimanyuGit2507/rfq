import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { FollowupsService } from '../src/modules/followups/followups.service.js';
import { QuotationsService } from '../src/modules/quotations/quotations.service.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** What happens when a rep, a colleague or a buyer corrects a quote after it was drafted. */
let s: Stack;
let otherCo: string;
const from = 'Pat Lee <pat@buyerco.test>';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);

async function quote(subject: string, body: string) {
  const { quote: q, version, rfq } = await s.quoteFor({ from, subject, body });
  return { id: q.id as string, url: `/v1/quotes/${q.id}`, version, rfqId: rfq.rfq.id as string };
}
async function call(method: 'get' | 'post' | 'patch' | 'delete', url: string, body: object = {}, status?: number) {
  const res = await s.api(method, url, method === 'get' ? undefined : body);
  expect(res.status, JSON.stringify(res.body)).toBe(status ?? (method === 'post' ? 201 : 200));
  return res.body;
}
const codes = (version: { exceptions: Array<{ code: string }> }) => version.exceptions.map((e) => e.code);

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,BX,50,1.50,0.90',
      'NUT-8812,A3,Hex Nut 1/2-13 Grade 8 Yellow Zinc,fasteners,EA,,,0.50,0',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  otherCo = await s.addCustomer({ erpId: 'C-2', name: 'OtherCo', domain: 'otherco.test' });
});
afterAll(() => s?.close());

it('keeps the price a rep typed worth the same when the unit changes', async () => {
  const q = await quote('Boxes', 'Please quote\n2 BX HB-304\n');
  const line = `${q.url}/lines/${q.version.lines[0].id}`;
  const typed = await call('patch', line, { rowVersion: q.version.row_version, unitPrice: '70' });
  expect(typed.version).toMatchObject({ total: '140' });

  const each = await call('patch', line, { rowVersion: typed.version.row_version, qty: '100', uom: 'EA' });
  expect(each.version.lines[0]).toMatchObject({ uom: 'EA', unit_price: '1.4', price_source: 'MANUAL' });
  expect(each.version).toMatchObject({ total: '140' });

  // A price typed together with the unit is for that unit.
  const both = await call('patch', line, { rowVersion: each.version.row_version, qty: '3', uom: 'BX', unitPrice: '65' });
  expect(both.version.lines[0]).toMatchObject({ uom: 'BX', unit_price: '65' });
  expect(both.version).toMatchObject({ total: '195' });
});

it('gives a quote a date that has not passed, and lets the rep choose it', async () => {
  const q = await quote('Dates', 'Please quote\n10 EA HB-304\n');
  const setDate = (date: string) =>
    inTenant((tx) => tx.$executeRaw`UPDATE quote_versions SET header = jsonb_set(header, '{validUntil}', to_jsonb(${date}::text)) WHERE quotation_id = ${q.id}::uuid AND frozen_at IS NULL`);

  // Drafted long ago and approved today.
  await setDate(day(-5));
  const approved = await call('post', `${q.url}/submit`, { rowVersion: q.version.row_version });
  expect(approved.version).toMatchObject({ status: 'approved', header: { validUntil: day(30) } });

  const next = await call('post', `${q.url}/new-version`);
  expect(next.version.header.validUntil).toBe(day(30));

  const chosen = await call('patch', `${q.url}/header`, { rowVersion: next.version.row_version, validUntil: day(12) });
  expect(chosen.version.header.validUntil).toBe(day(12));
  await call('patch', `${q.url}/header`, { rowVersion: chosen.version.row_version, validUntil: day(-1) }, 400);
  await call('patch', `${q.url}/header`, { rowVersion: chosen.version.row_version, validUntil: '2027-02-31' }, 400);

  // Sent long ago; the revision starts a new period.
  await setDate(day(-5));
  await inTenant((tx) => tx.quoteVersion.updateMany({ where: { quotation_id: q.id, version: 2 }, data: { status: 'approved', frozen_at: new Date() } }));
  const revised = await call('post', `${q.url}/new-version`);
  expect(revised.version).toMatchObject({ version: 3, header: { validUntil: day(30) } });
});

it('deletes only a line of the quote it was asked for', async () => {
  const mine = await quote('Mine', 'Please quote\n10 EA HB-304\n');
  const theirs = await quote('Theirs', 'Please quote\n20 EA HB-304\n');
  await call('delete', `${mine.url}/lines/${theirs.version.lines[0].id}`, { rowVersion: mine.version.row_version }, 404);
  expect((await call('get', theirs.url)).version.lines).toHaveLength(1);
});

it('leaves the request with the rep until the question has gone to the buyer', async () => {
  const q = await quote('Unclear', 'Please quote\n10 hex bolts stainless\n');
  const status = async () => (await call('get', `/v1/rfqs/${q.rfqId}`)).rfq.status;
  await call('post', `/v1/rfqs/${q.rfqId}/clarify`);
  expect(await status()).toBe('drafted');
  await call('post', `/v1/rfqs/${q.rfqId}/clarify/sent`);
  expect(await status()).toBe('needs_buyer');
});

it('quotes something that is not in the catalog at the price a rep typed', async () => {
  const q = await quote('Special', 'Please quote\n10 EA HB-304\n12 EA custom welded bracket per drawing 7\n');
  const line = q.version.lines[1];
  expect(codes(q.version)).toContain('UNMATCHED_LINE');
  const priced = await call('patch', `${q.url}/lines/${line.id}`, { rowVersion: q.version.row_version, unitPrice: '18.50' });
  expect(codes(priced.version)).not.toContain('UNMATCHED_LINE');
  // Its cost is not known, and the quote says so.
  expect(priced.version.exceptions.find((e: any) => e.line_id === line.id)).toMatchObject({ code: 'NO_COST', severity: 'warning' });
  expect(priced.version).toMatchObject({ total: '237' });

  const added = await call('post', `${q.url}/lines`, { rowVersion: priced.version.row_version, rawBuyerText: 'Crating', qty: '1', uom: 'EA', unitPrice: '40' });
  expect(added.version.lines[2]).toMatchObject({ description_snapshot: 'Crating', extended_price: '40', price_source: 'MANUAL' });

  // Without a catalog item there is no way to turn a price per piece into one per box.
  const unit = await call('patch', `${q.url}/lines/${line.id}`, { rowVersion: added.version.row_version, uom: 'BX' });
  expect(codes(unit.version)).toContain('UNMATCHED_LINE');
});

it('counts a cost of zero as not known, and asks a manager when the company wants that', async () => {
  const q = await quote('No cost', 'Please quote\n100 EA NUT-8812\n');
  expect(q.version.lines[0]).toMatchObject({ sku_snapshot: 'NUT-8812', unit_cost: null, margin: null });
  expect(q.version.exceptions.find((e: any) => e.code === 'NO_COST')).toMatchObject({ severity: 'warning' });

  await call('patch', '/v1/thresholds', { items: [{ key: 'approval.no_cost', scope: 'tenant', scopeRef: '', value: 'true' }] });
  const asked = await call('post', `${q.url}/submit`, { rowVersion: q.version.row_version });
  expect(asked.version.status).toBe('awaiting_approval');
  await call('patch', '/v1/thresholds', { items: [{ key: 'approval.no_cost', scope: 'tenant', scopeRef: '', value: 'false' }] });
});

it('reads a request that a purchasing system sent by itself', async () => {
  const q = await s.quoteFor({ from, subject: 'RFQ 8841 from purchasing', body: 'Please quote\n25 EA HB-304\n', headers: ['Auto-Submitted: auto-generated'] });
  expect(q.version.lines).toHaveLength(1);
});

it('drafts only the follow-ups that are due and leaves the others standing', async () => {
  const sent = [];
  for (const name of ['One', 'Two']) {
    const q = await quote(`Follow ${name}`, 'Please quote\n10 EA HB-304\n');
    await call('post', `${q.url}/submit`, { rowVersion: q.version.row_version });
    await call('post', `${q.url}/mark-sent`);
    sent.push(q.id);
  }
  const first = { quotation_id: { in: sent }, step: 3 };
  await inTenant((tx) => tx.followup.updateMany({ where: first, data: { due_at: new Date(Date.now() - 1000) } }));
  // While this run writes the first one, another run finishes both.
  vi.spyOn(s.get(LlmService), 'run').mockImplementationOnce(async () => {
    await inTenant((tx) => tx.followup.updateMany({ where: first, data: { status: 'drafted' } }));
    return { output: { opener: 'Hello' } } as never;
  });
  await s.get(FollowupsService).runTick(TENANT);
  const later = await inTenant((tx) => tx.followup.findMany({ where: { quotation_id: { in: sent }, step: { not: 3 } } }));
  expect(later.map((f) => f.status)).toEqual(Array(4).fill('scheduled'));
});

it('quotes in the currency of the chosen country', async () => {
  await call('patch', '/v1/settings', { regionPack: 'ca' });
  expect((await call('get', '/v1/settings')).currency).toBe('CAD');
  const q = await quote('Canada', 'Please quote\n10 EA HB-304\n');
  expect(q.version.header.currency).toBe('CAD');
  await call('patch', '/v1/settings', { regionPack: 'us' });
  // A quote keeps the currency it was made in.
  expect((await call('get', `${q.url}/reply-text`)).text).toContain('CA$15.00');
});

it('explains a price in the currency it is in', async () => {
  await call('patch', '/v1/settings', { regionPack: 'uk' });
  const q = await quote('Britain', 'Please quote\n10 EA HB-304\n');
  await call('patch', '/v1/settings', { regionPack: 'us' });
  expect(q.version.lines[0].price_explanation).toMatch(/£1\.50/);
});

it('attaches the version that was approved, also when a colleague has started a new one', async () => {
  const q = await quote('Two hands', 'Please quote\n10 EA HB-304\n');
  await call('post', `${q.url}/submit`, { rowVersion: q.version.row_version });
  await call('post', `${q.url}/new-version`);
  expect((await s.get(QuotationsService).renderPdf(TENANT, q.id, 1)).pdfKey).toMatch(/\/v1\.pdf$/);
  expect((await s.get(QuotationsService).renderPdf(TENANT, q.id)).pdfKey).toMatch(/\/v2-draft\.pdf$/);
});

it('makes one sales order from a quote, not one from each version', async () => {
  const q = await quote('One order', 'Please quote\n10 EA HB-304\n');
  await call('post', `${q.url}/submit`, { rowVersion: q.version.row_version });
  await call('post', `${q.url}/write`, { docType: 'SALES_ORDER' });
  const next = await call('post', `${q.url}/new-version`);
  await call('post', `${q.url}/submit`, { rowVersion: next.version.row_version });
  const refused = await call('post', `${q.url}/write`, { docType: 'SALES_ORDER' }, 409);
  expect(refused.error.message).toMatch(/already/);
  // The estimate of a new version is a document of its own.
  await call('post', `${q.url}/write`, { docType: 'ESTIMATE' });
});

it('answers an address that cannot exist with "not found"', async () => {
  for (const url of ['/v1/rfqs/none', '/v1/quotes/none', '/v1/quotes/none/versions', '/v1/quotes/none/writes', '/v1/orders/none', '/v1/customers/none']) {
    expect((await call('get', url, {}, 404)).error.code, url).toBe('NOT_FOUND');
  }
});

it('does not give a customer the prices that were read for another', async () => {
  const q = await quote('Changed meanwhile', 'Please quote\n10 EA HB-304\n');
  const erp = s.get(ErpService);
  const spy = vi.spyOn(erp, 'fetchLiveSnapshot').mockImplementationOnce(async (_tenant, _customer, items) => {
    spy.mockRestore();
    await call('patch', `${q.url}/header`, { rowVersion: q.version.row_version, customerId: otherCo });
    return {
      at: new Date().toISOString(),
      live: true,
      items: Object.fromEntries(items.map((id) => [id, { erpItemId: id, unitPrice: '0.25', priceUom: 'EA', priceKind: 'contract', isActive: true, validUoms: ['EA'] }])),
    };
  });
  await call('post', `${q.url}/refresh-live`);
  const now = await call('get', q.url);
  expect(now.quotation.customer_id).toBe(otherCo);
  expect(now.version.lines[0].unit_price).toBe('1.5');
});

it('leaves nothing of the customer on a quote that has none any more', async () => {
  const q = await quote('Nobody', 'Please quote\n10 EA HB-304\n');
  expect(q.version.header).toMatchObject({ customerName: 'BuyerCo', customerErpId: 'C-1' });
  const { version } = await call('patch', `${q.url}/header`, { rowVersion: q.version.row_version, customerId: null });
  expect(version.header).toMatchObject({ customerName: 'Unknown Customer', customerErpId: null });
});
