import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** Quantities and prices that could be taken for something else, and cost somebody money. */
let s: Stack;
const PAT = 'Pat <pat@buyerco.test>';
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}, status = 201) => (await s.api('post', url, body).expect(status)).body;
const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => s.get<TenancyService>(TenancyService).withTenant(TENANT, work);
let vendorId: string;

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,C,100,10.00,6.00',
      'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,C,100,14.00,8.00',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  vendorId = (await post('/v1/vendors', { erpVendorId: 'V-1', name: 'Apex', emails: ['sales@apex.test'] })).id;
});
afterAll(() => s?.close());

const quoteFor = async (subject: string, body = 'Please quote\n100 EA HB-304\n') => {
  const { quote } = await s.quoteFor({ from: PAT, subject, body });
  return get(`/v1/quotes/${quote.id}`);
};

it('reads thousands in a table, and asks when the cell and the unit column disagree', async () => {
  const { quote } = await s.quoteFor({
    from: PAT,
    subject: 'List',
    body: 'See the list.',
    attachments: [{ name: 'l.csv', content: 'Part Number,Description,Qty,UOM\nHB-304,,10k,EA\nHB-316,,5M,EA\n' }],
  });
  const { version } = await get(`/v1/quotes/${quote.id}`);
  expect(version.lines.map((l: any) => [l.sku_snapshot, l.requested_qty === null ? null : Number(l.requested_qty)])).toEqual([['HB-304', 10000], ['HB-316', null]]);
  expect(version.exceptions.map((e: any) => e.code)).toContain('MISSING_QTY');
});

it('holds a quote until somebody has looked into a file that could not be read', async () => {
  const { quote } = await s.quoteFor({ from: PAT, subject: 'Damaged', body: 'Please quote\n100 EA HB-304\n', attachments: [{ name: 'more.xlsx', content: 'not a workbook' }] });
  const { version } = await get(`/v1/quotes/${quote.id}`);
  expect(version.exceptions.map((e: any) => e.code)).toContain('FILE_NOT_READ');
  const refused = await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version }, 400);
  expect(refused.error.details.blockingCodes).toEqual(['FILE_NOT_READ']);

  const looked = (await s.api('patch', `/v1/quotes/${quote.id}/header`, { rowVersion: version.row_version, filesChecked: true }).expect(200)).body.version;
  expect(looked.exceptions.map((e: any) => e.code)).not.toContain('FILE_NOT_READ');
  expect((await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: looked.row_version })).version.status).toBe('approved');
  const trail = await inTenant((tx) => tx.auditEvent.findMany({ where: { entity_id: quote.id, action: 'quote.files_checked' } }));
  expect(trail).toHaveLength(1);
});

const supplierPrice = async (quoteId: string, lineId: string, replyText = 'We can supply at $1.20 EA, 5 days lead time') => {
  const [asked] = (await post(`/v1/quotes/${quoteId}/vendor-requests`, { lineIds: [lineId], vendorIds: [vendorId] })).items;
  return post(`/v1/vendor-requests/${asked.id}/parse-reply`, { replyText });
};

it('takes a supplier price without a unit for the unit they were asked in', async () => {
  const full = await quoteFor('Supplier unit');
  const line = full.version.lines[0];
  const reply = await supplierPrice(full.quotation.id, line.id, 'We can supply at $1.20, 5 days lead time');
  expect(reply.unitAssumed).toEqual([expect.stringContaining('1.20 per EA')]);
  // The rep meanwhile quotes it by the hundred. The supplier's $1.20 still is for one.
  await s.api('patch', `/v1/quotes/${full.quotation.id}/lines/${line.id}`, { rowVersion: full.version.row_version, qty: '1', uom: 'C' }).expect(200);
  await post(`/v1/vendor-quotes/${reply.id}/apply`, { markupPct: '0' });
  const [after] = (await get(`/v1/quotes/${full.quotation.id}`)).version.lines;
  expect([after.uom, Number(after.unit_cost)]).toEqual(['C', 120]);
});

it('does not put a supplier price on an item they were not asked about', async () => {
  const full = await quoteFor('Supplier item');
  const line = full.version.lines[0];
  const reply = await supplierPrice(full.quotation.id, line.id);
  const other = (await get('/v1/catalog/search?q=HB-316')).items[0].id;
  await post(`/v1/quotes/${full.quotation.id}/lines/${line.id}/swap`, { rowVersion: full.version.row_version, catalogItemId: other });
  const refused = await post(`/v1/vendor-quotes/${reply.id}/apply`, { markupPct: '25' }, 409);
  expect(refused.error.message).toContain('HB-304');
  expect((await get(`/v1/quotes/${full.quotation.id}`)).version.lines[0].price_source).not.toBe('VENDOR_QUOTE');
});

it('asks the ERP again before a quote with old prices is approved', async () => {
  const full = await quoteFor('Old prices');
  const id = full.quotation.id as string;
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  const age = () =>
    inTenant(async (tx) => {
      const { live_snapshot } = await tx.quoteVersion.findFirstOrThrow({ where: { quotation_id: id } });
      const erpItemId = (await tx.catalogItem.findFirstOrThrow({ where: { sku: 'HB-304' } })).erp_item_id;
      const items = { [erpItemId]: { erpItemId, unitPrice: '10', priceKind: 'standard', priceUom: 'EA', isActive: true, validUoms: ['EA'] } };
      await tx.quoteVersion.updateMany({
        where: { quotation_id: id },
        data: { prices_live: true, live_snapshot_at: twoDaysAgo, live_snapshot: { ...(live_snapshot as object), live: true, at: twoDaysAgo.toISOString(), items } },
      });
      return erpItemId;
    });
  const erpItemId = await age();
  const now = { at: new Date().toISOString(), live: true, items: { [erpItemId]: { erpItemId, unitPrice: '11', priceKind: 'standard' as const, priceUom: 'EA', isActive: true, validUoms: ['EA'] } } };
  const ask = vi.spyOn(s.get<ErpService>(ErpService), 'fetchLiveSnapshot').mockResolvedValue(now);
  try {
    const refused = await post(`/v1/quotes/${id}/submit`, { rowVersion: full.version.row_version }, 409);
    expect(refused.error.message).toMatch(/1,000\.00.*1,100\.00/);
    expect(ask).toHaveBeenCalledTimes(1);
    const { version } = await get(`/v1/quotes/${id}`);
    expect(Number(version.total)).toBe(1100);
    // Asked a moment ago: approved without asking again.
    expect((await post(`/v1/quotes/${id}/submit`, { rowVersion: version.row_version })).version.status).toBe('approved');
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {
    ask.mockRestore();
  }
});
