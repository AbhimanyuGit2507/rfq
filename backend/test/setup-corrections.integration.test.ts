import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** What a company without an ERP does by hand: files, prices, supplier quotes, addresses and follow-ups. */
let s: Stack;
let acme: string;
let other: string;

const CATALOG = [
  'sku,name,description,mpn,upc,category,base_uom,uom_2,factor_2,list_price,standard_cost,qty_available',
  'HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,Full thread,A1,111222333444,bolts,EA,BX,50,1.50,0.90,400',
  'HB-316,Hex Bolt 1/2-13 x 2 316 Stainless Steel,,A2,,bolts,EA,BX,50,2.25,1.30,80',
  'HB-316P,Hex Bolt 1/2-13 x 2 316 Stainless Steel Passivated,,A3,,bolts,EA,,,2.75,1.60,80',
  'SCR-C,Wood Screw #8 x 1 Brass,,A4,,screws,C,,,9.00,4.00,30',
].join('\n');

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(CATALOG);
  acme = await s.addCustomer({ erpId: 'C-1', name: 'Acme Supply', domain: 'acmesupply.test' });
  other = await s.addCustomer({ erpId: 'C-2', name: 'Other Works', domain: 'otherworks.test' });
});
afterAll(() => s?.close());

const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => s.get<TenancyService>(TenancyService).withTenant(TENANT, work);
const call = async (method: 'get' | 'post' | 'patch' | 'delete', url: string, body?: object, status?: number) => {
  const res = await s.api(method, url, body);
  if (status ? res.status !== status : res.status >= 400) throw new Error(`${method} ${url} answered ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
};
const item = (sku: string) => inTenant((tx) => tx.catalogItem.findFirstOrThrow({ where: { sku } }));
const load = async (...rows: string[]) => {
  const imp = await call('post', '/v1/catalog/imports', { csvText: rows.join('\n'), mode: 'delta' });
  return call('post', `/v1/catalog/imports/${imp.importId}/confirm-mapping`, { mapping: imp.proposedMapping });
};
const list = (kind: string, rows: string[], save = true) =>
  call('post', '/v1/lists', { kind, name: 'list.csv', content: Buffer.from(rows.join('\n')).toString('base64'), save });
let n = 0;
const ask = async (who: 'acmesupply' | 'otherworks', ...lines: string[]) =>
  s.quoteFor({ from: `Pat <pat@${who}.test>`, subject: `RFQ ${++n}`, body: `Please quote\n${lines.join('\n')}\n` });

describe('a file with some of the columns', () => {
  it('changes only what is in it', async () => {
    const before = await item('HB-304');
    expect(await load('sku,name,list price', 'HB-304,Hex Bolt 1/2-13 x 2 304 Stainless Steel,1.60', 'SCR-C,Wood Screw #8 x 1 Brass,9.50')).toMatchObject({ validRows: 2, rejectedRows: 0 });
    const after = await item('HB-304');
    expect(Number(after.list_price)).toBe(1.6);
    for (const key of ['description', 'mpn', 'mpn_norm', 'upc', 'category_code', 'base_uom', 'uom_conversions', 'standard_cost', 'qty_available_cache'] as const) {
      expect([key, after[key]]).toEqual([key, before[key]]);
    }
    // Sold by the hundred, and it stays so. Read as one piece it would cost a hundred times as much.
    expect(await item('SCR-C')).toMatchObject({ base_uom: 'C' });
  });

  it('needs no names for items that are there, and says which new ones it could not add', async () => {
    const res = await load('Item Number,Price', 'HB-316,2.30', 'NEW-1,4.00');
    expect(res).toMatchObject({ validRows: 1, rejectedRows: 1, problems: [{ row: 3, message: expect.stringMatching(/NEW-1.*name/i) }] });
    expect(await item('HB-316')).toMatchObject({ name: 'Hex Bolt 1/2-13 x 2 316 Stainless Steel' });
    expect(Number((await item('HB-316')).list_price)).toBe(2.3);
  });

  it('renews the date of a cost it brings, and of no other', async () => {
    await inTenant((tx) => tx.catalogItem.updateMany({ data: { cost_updated_at: new Date('2025-01-01') } }));
    await load('sku,cost', 'HB-304,0.95');
    expect((await item('HB-304')).cost_updated_at!.getFullYear()).toBeGreaterThan(2025);
    await load('sku,price', 'HB-316,2.25');
    expect((await item('HB-316')).cost_updated_at!.getFullYear()).toBe(2025);
  });

  it('reads a pack of 1,000 and keeps two columns of the same name apart', async () => {
    const res = await load('sku,name,uom,pack uom,pack qty,Price,Price', 'PK-1,Rivet 1/8 x 1/4 Aluminum,EA,BX,"1,000",0.05,0.09');
    expect(res).toMatchObject({ validRows: 1 });
    expect((await item('PK-1')).uom_conversions).toContainEqual(expect.objectContaining({ uom: 'BX', factor: '1000' }));
    expect(Number((await item('PK-1')).list_price)).toBe(0.05);
  });

  it('says why a pack size was not used', async () => {
    const res = await load('sku,name,uom,pack uom,pack qty', 'PK-2,Rivet 3/16 x 1/2 Aluminum,EA,BX,about 50');
    expect(res).toMatchObject({ validRows: 1, rejectedRows: 0, problems: [{ row: 2, message: expect.stringContaining('about 50') }] });
  });
});

describe('an item without an ERP', () => {
  it('can be changed and taken out of use', async () => {
    const { id } = await item('PK-2');
    await call('patch', `/v1/catalog/items/${id}`, { name: 'Rivet 3/16 x 1/2 Steel', listPrice: '0.12', standardCost: '0.05', mpn: 'RV-9', isActive: true });
    expect(await item('PK-2')).toMatchObject({ name: 'Rivet 3/16 x 1/2 Steel', mpn: 'RV-9', mpn_norm: 'RV9' });
    // Found by what it says now, not by what it said before.
    expect(((await item('PK-2')).specs as { material?: string }).material).not.toBe('aluminum');
    await call('patch', `/v1/catalog/items/${id}`, { listPrice: '-1' }, 400);
    await call('patch', `/v1/catalog/items/${id}`, { name: ' ' }, 400);
    await call('patch', `/v1/catalog/items/${id}`, { isActive: false });
    expect((await call('get', '/v1/catalog/search?q=PK-2')).items.map((i: { sku: string }) => i.sku)).not.toContain('PK-2');
    await call('patch', `/v1/catalog/items/${crypto.randomUUID()}`, { isActive: false }, 404);
  });
});

describe('contract prices from a file', () => {
  it.each(['Customer Name', 'Account Name', 'Company', 'Sold To', 'Bill-To Customer', 'Ship To Name'])('finds the customer under “%s”', async (header) => {
    const res = await list('prices', [`${header},Item,Price`, 'Acme Supply,HB-304,1.10'], false);
    expect(res.columns).toMatchObject({ customer: 0, item: 1, price: 2 });
    expect(res.notes).toEqual([]);
  });

  it('says so when the prices are for every customer, and can take them out again', async () => {
    const rows = ['Buyer Ref,Item,Price', 'Acme Supply,HB-304,1.10'];
    expect((await list('prices', rows, false)).notes).toEqual([expect.stringMatching(/every customer/)]);
    await list('prices', rows);
    await list('prices', ['Customer,Item,Price', 'C-1,HB-316,2.00', 'C-2,HB-316,2.10']);
    expect(await call('get', '/v1/price-rules')).toMatchObject({ fromFile: 3, fromFileForAll: 1 });
    await call('delete', '/v1/price-rules/from-file?for=everyone');
    expect(await call('get', '/v1/price-rules')).toMatchObject({ fromFile: 2, fromFileForAll: 0 });
    await call('delete', '/v1/price-rules/from-file?for=customers');
    expect(await call('get', '/v1/price-rules')).toMatchObject({ fromFile: 0 });
    await call('delete', '/v1/price-rules/from-file?for=nobody', undefined, 400);
  });
});

describe('a price level', () => {
  it('works without an ERP', async () => {
    await list('customers', ['Customer number,Name,Price level', 'C-2,Other Works,Wholesale']);
    const level = await call('post', '/v1/price-rules', { ruleType: 'PRICE_LEVEL', rulePayload: { level: 'Wholesale', pct: '-10' } });
    const everyone = await call('post', '/v1/price-rules', { ruleType: 'PCT_OFF_LIST', rulePayload: { pct: '2' } });
    expect((await call('get', '/v1/price-rules')).levels).toEqual(['Wholesale']);
    const { version } = await ask('otherworks', '10 ea Rivet 1/8 x 1/4 Aluminum', '10 ea Hex Bolt 1/2-13 x 2 304 Stainless Steel');
    expect(version.lines[1]).toMatchObject({ sku_snapshot: 'HB-304' });
    expect(Number(version.lines[1].unit_price)).toBeCloseTo(1.6 * 0.9, 4);
    for (const rule of [level, everyone]) await call('delete', `/v1/price-rules/${rule.id}`);
  });
});

describe('a substitute', () => {
  const line = '10 ea Hex Bolt 1/2-13 x 2 316 Stainless Steel';
  const swap = async (sku: string, more: object = {}) => {
    const { quote, version } = await ask('acmesupply', line);
    const picked = await call('post', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}/swap`, { rowVersion: version.row_version, catalogItemId: (await item(sku)).id, ...more });
    await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: picked.version.row_version });
  };

  it('chosen once does not become what the customer always gets', async () => {
    // Two items fit these words, so a person chooses.
    await swap('HB-316P', { substitute: true });
    expect((await ask('acmesupply', line)).version.lines[0].sku_snapshot).toBeNull();
    // Chosen as what the customer means, it is remembered.
    await swap('HB-316');
    expect((await ask('acmesupply', line)).version.lines[0].sku_snapshot).toBe('HB-316');
  });

  it('or another choice never replaces a part number the customer’s own list gives', async () => {
    await list('part_numbers', ['Customer,Customer Part Number,Our Item', 'C-1,AC-900,HB-304']);
    const byNumber = () =>
      s.quoteFor({ from: 'Pat <pat@acmesupply.test>', subject: `By number ${++n}`, body: 'Please quote the attached list.', attachments: [{ name: 'l.csv', content: 'Part Number,Description,Qty,UOM\nAC-900,,5,EA\n' }] });
    const { quote, version } = await byNumber();
    expect(version.lines[0].sku_snapshot).toBe('HB-304');
    const picked = await call('post', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}/swap`, { rowVersion: version.row_version, catalogItemId: (await item('HB-316')).id });
    await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: picked.version.row_version });
    expect((await byNumber()).version.lines[0].sku_snapshot).toBe('HB-304');
  });
});

it('still knows an item by its full name after the customer got it once', async () => {
  const line = '10 ea Hex Bolt 1/2-13 x 2 304 Stainless Steel';
  for (let i = 0; i < 2; i++) {
    const { quote, version } = await ask('acmesupply', line);
    expect(version.lines[0].sku_snapshot).toBe('HB-304');
    await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  }
});

describe('a cross-reference that was switched off', () => {
  it('stays off when a quote with the same words is approved', async () => {
    const words = '10 ea bolt hex thing for the pump';
    const first = await ask('otherworks', words);
    const pick = async ({ quote, version }: Awaited<ReturnType<typeof ask>>) => {
      const picked = await call('post', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}/swap`, { rowVersion: version.row_version, catalogItemId: (await item('HB-304')).id });
      await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: picked.version.row_version });
    };
    await pick(first);
    const own = () => call('get', `/v1/aliases?customerId=${other}`).then((r) => r.items.find((a: { raw_text_norm: string }) => a.raw_text_norm.includes('pump')));
    await call('patch', `/v1/aliases/${(await own()).id}`, { status: 'retired' });
    const second = await ask('otherworks', words);
    expect(second.version.lines[0].sku_snapshot).toBeNull();
    await pick(second);
    expect((await own()).status).toBe('retired');
  });
});

describe('a supplier quote', () => {
  it('can still be used after the quote was revised, and shows what the supplier asked for', async () => {
    const { quote, version } = await ask('acmesupply', '10 ea Hex Bolt 1/2-13 x 2 304 Stainless Steel');
    const vendor = await call('post', '/v1/vendors', { erpVendorId: 'V-1', name: 'Bolt Mill', emails: ['sales@boltmill.test'] });
    const made = await call('post', `/v1/quotes/${quote.id}/vendor-requests`, { lineIds: [version.lines[0].id], vendorIds: [vendor.id] });
    const request = (made.items ?? made.requests ?? made)[0];
    const approved = await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
    expect(approved.version.status).toBe('approved');

    await call('post', `/v1/vendor-requests/${request.id}/parse-reply`, { replyText: '1. $0.80 each', freightAmount: 'free' }, 400);
    const read = await call('post', `/v1/vendor-requests/${request.id}/parse-reply`, { replyText: '1. $0.80 each, 2 weeks', freightAmount: '$1,250.00' });
    expect(Number(read.freight_amount)).toBe(1250);
    await call('post', `/v1/vendor-quotes/${read.id}/apply`, { markupPct: '50' }, 409);

    await call('post', `/v1/quotes/${quote.id}/new-version`, {});
    await call('post', `/v1/vendor-quotes/${read.id}/apply`, { markupPct: '50' });
    const now = await call('get', `/v1/quotes/${quote.id}`);
    expect(Number(now.version.lines[0].unit_price)).toBeCloseTo(1.2, 4);
    const [shown] = (await call('get', '/v1/vendor-requests')).items;
    expect(shown.quotes[0].lines[0]).toMatchObject({ selected: true });
  });

  it('is not used for another line that has the number of the one asked about', async () => {
    const { quote, version } = await ask('acmesupply', '10 ea Hex Bolt 1/2-13 x 2 304 Stainless Steel');
    const vendor = await call('post', '/v1/vendors', { erpVendorId: 'V-2', name: 'Bracket Shop', emails: ['sales@brackets.test'] });
    const made = await call('post', `/v1/quotes/${quote.id}/vendor-requests`, { lineIds: [version.lines[0].id], vendorIds: [vendor.id] });
    const request = (made.items ?? made.requests ?? made)[0];
    const read = await call('post', `/v1/vendor-requests/${request.id}/parse-reply`, { replyText: '1. $80.00 each, 2 weeks' });
    await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
    await call('post', `/v1/quotes/${quote.id}/new-version`, {});
    const next = await call('get', `/v1/quotes/${quote.id}`);
    // Neither has an item of the catalog. The line asked about was deleted, and another was typed in.
    await inTenant(async (tx) => {
      await tx.vendorRequestLine.updateMany({ where: { vendor_request_id: request.id }, data: { sku: null } });
      await tx.quoteLine.update({ where: { id: next.version.lines[0].id }, data: { sku_snapshot: null, raw_buyer_text: 'paint', description_snapshot: 'paint' } });
    });
    const refused = await call('post', `/v1/vendor-quotes/${read.id}/apply`, { markupPct: '50' }, 409);
    expect(refused.error.message).toContain('Ask them again');
  });
});

describe('the address for requests', () => {
  it('typed wrong can be put right, and one nothing has come to can be removed', async () => {
    const made = await call('post', '/v1/mailboxes', { displayAddress: 'qoutes@acme.test' });
    await call('patch', `/v1/mailboxes/${made.id}`, { displayAddress: 'rfq@acme.test' });
    const mine = async () => (await call('get', '/v1/mailboxes')).items.map((m: { display_address: string }) => m.display_address);
    expect(await mine()).toEqual(['quotes@acme.test', 'rfq@acme.test']);
    await call('patch', `/v1/mailboxes/${made.id}`, { displayAddress: 'quotes@acme.test' }, 409);
    await call('delete', `/v1/mailboxes/${made.id}`);
    expect(await mine()).toEqual(['quotes@acme.test']);
    const [used] = (await call('get', '/v1/mailboxes')).items;
    await call('delete', `/v1/mailboxes/${used.id}`, undefined, 409);
  });

  it('says that an email came as a forward, until one comes as it should', async () => {
    const box = async () => (await call('get', '/v1/mailboxes')).items[0].status;
    const before = await inTenant((tx) => tx.message.count());
    await s.deliver({ from: 'Quotes <quotes@acme.test>', subject: 'Fwd: RFQ', body: '---------- Forwarded message ---------\nFrom: Pat <pat@acmesupply.test>\nPlease quote 5 ea hex bolt' });
    for (let i = 0; i < 50 && (await inTenant((tx) => tx.message.count())) === before; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await box()).toBe('needs_redirect_fix');
    await s.sendMail({ from: 'Pat <pat@acmesupply.test>', subject: 'RFQ again', body: 'Please quote 5 ea hex bolt' });
    expect(await box()).toBe('active');
  });
});

describe('follow-ups', () => {
  it('come when the company wants them, or not at all', async () => {
    const steps = async (days: number[] | undefined) => {
      if (days) await call('patch', '/v1/settings', { followupDays: days });
      const { quote, version } = await ask('otherworks', '10 ea Hex Bolt 1/2-13 x 2 304 Stainless Steel');
      await call('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
      await call('post', `/v1/quotes/${quote.id}/mark-sent`, {});
      return (await inTenant((tx) => tx.followup.findMany({ where: { quotation_id: quote.id }, orderBy: { step: 'asc' } }))).map((f) => f.step);
    };
    expect(await steps(undefined)).toEqual([3, 7, 14]);
    expect(await steps([5])).toEqual([5]);
    expect(await steps([])).toEqual([]);
    await call('patch', '/v1/settings', { followupDays: [0] }, 400);
    await call('patch', '/v1/settings', { followupDays: [3, 3] }, 400);
    await call('patch', '/v1/settings', { followupDays: [3, 7, 14] });
  });
});
