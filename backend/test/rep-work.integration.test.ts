import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { PASSWORD, type Stack, startStack, TENANT } from './harness.js';

/** What a sales rep does all day, without a manager at their side. */
let s: Stack;
let rep: { cookie: string[]; csrf: string };
const as = (method: 'get' | 'post' | 'patch', url: string, body?: object) => {
  const r = request(s.app.getHttpServer())[method](url).set('Cookie', rep.cookie).set('X-CSRF-Token', rep.csrf);
  return body ? r.send(body) : r;
};
const get = async (url: string) => (await as('get', url).expect(200)).body;
const post = async (url: string, body: object = {}) => (await as('post', url, body).expect(201)).body;
const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => s.get<TenancyService>(TenancyService).withTenant(TENANT, work);

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,10.00,6.00',
      'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,14.00,8.00',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  const id = crypto.randomUUID();
  await inTenant((tx) => tx.user.create({ data: { id, tenant_id: TENANT, name: 'Robin Reed', email: 'rep@acme.test', role: 'rep' } }));
  await s.get(PlatformService).createIdentity(id, TENANT, 'rep@acme.test', await s.get(AuthService).hashPassword(PASSWORD));
  const login = await request(s.app.getHttpServer()).post('/v1/auth/login').send({ email: 'rep@acme.test', password: PASSWORD }).expect(200);
  rep = { cookie: login.headers['set-cookie'] as unknown as string[], csrf: login.body.csrfToken };
});
afterAll(() => s?.close());

const settle = async (id: string, change: (line: any) => object) => {
  const { version } = await get(`/v1/quotes/${id}`);
  let row = version.row_version;
  for (const l of version.lines) row = (await as('patch', `/v1/quotes/${id}/lines/${l.id}`, { rowVersion: row, ...change(l) }).expect(200)).body.version.row_version;
  return (await post(`/v1/quotes/${id}/submit`, { rowVersion: row })).version;
};
const asked = async (from: string, subject: string, body = 'Please quote\n100 EA HB-304\n') => {
  const { rfq, ...rest } = await s.quoteFor({ from, subject, body });
  return { rfq: rfq.rfq, ...rest };
};

it('lets a rep add the customer a request is from', async () => {
  const { rfq, quote, version } = await asked('Lee <lee@newco.test>', 'First request');
  expect(version.exceptions.map((e: any) => e.code)).toContain('CUSTOMER_UNKNOWN');
  const made = await post('/v1/customers', { name: 'NewCo', emailDomains: ['lee@newco.test'] });
  expect(made).toMatchObject({ name: 'NewCo', email_domains: ['newco.test'] });
  const now = (await as('patch', `/v1/quotes/${quote.id}/header`, { rowVersion: version.row_version, customerId: made.id }).expect(200)).body;
  expect(now.version.exceptions.map((e: any) => e.code)).not.toContain('CUSTOMER_UNKNOWN');
  expect((await get(`/v1/rfqs/${rfq.id}`)).customerName).toBe('NewCo');

  // Prices, credit and terms stay with a manager. So does a second customer of the same name, by mistake.
  await as('post', '/v1/customers', { name: 'Rich Co', creditLimit: '99999' }).expect(403);
  await as('post', '/v1/customers', { name: ' newco ' }).expect(409);
  // Free mail says nothing about the company.
  expect((await post('/v1/customers', { name: 'One person', emailDomains: ['someone@gmail.com'] })).email_domains).toEqual([]);
});

it('lets a rep put a request away and take it back', async () => {
  const { rfq, quote } = await asked('Pat <pat@buyerco.test>', 'Not for us');
  const listed = async (tab: string) => (await get(`/v1/rfqs?tab=${tab}`)).items.some((r: any) => r.id === rfq.id);
  expect(await listed('to_review')).toBe(true);
  await post(`/v1/rfqs/${rfq.id}/close`, { reason: 'no_quote' });
  expect(await listed('to_review')).toBe(false);
  expect(await listed('closed')).toBe(true);
  await post(`/v1/rfqs/${rfq.id}/retry`);
  expect(await listed('to_review')).toBe(true);
  // What was done on the quote is still there.
  expect((await get(`/v1/rfqs/${rfq.id}`)).quote.quotation.id).toBe(quote.id);

  await settle(quote.id, () => ({ unitPrice: '10.00' }));
  await post(`/v1/quotes/${quote.id}/mark-sent`);
  expect((await as('post', `/v1/rfqs/${rfq.id}/close`, { reason: 'no_quote' }).expect(409)).body.error.message).toMatch(/lost/i);
});

it('counts a quote as sent once the buyer has answered it, and says it was accepted', async () => {
  const { rfq, quote } = await asked('Pat <pat@buyerco.test>', 'Accept online');
  await settle(quote.id, () => ({ unitPrice: '10.00' }));
  const { token } = await post(`/v1/quotes/${quote.id}/buyer-link`);
  await request(s.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);
  expect((await get(`/v1/quotes/${quote.id}`)).quotation).toMatchObject({ status: 'sent', outcome: 'won' });
  expect((await get('/v1/rfqs?tab=sent')).items.find((r: any) => r.id === rfq.id)).toMatchObject({ quoteOutcome: 'won' });
  expect(await inTenant((tx) => tx.followup.count({ where: { quotation_id: quote.id, status: 'scheduled' } }))).toBe(0);
});

it('tells the buyer where an item is not what they asked for', async () => {
  const { quote, version } = await asked('Pat <pat@buyerco.test>', 'Substitute', 'Please quote\n100 EA Hex Bolt 1/2-13 x 2 304 Stainless Steel\n');
  const other = (await get('/v1/catalog/search?q=HB-316')).items[0];
  const line = version.lines.find((l: any) => /Hex Bolt/.test(l.raw_buyer_text));
  const swapped = (await post(`/v1/quotes/${quote.id}/lines/${line.id}/swap`, { rowVersion: version.row_version, catalogItemId: other.id })).version;
  let row = swapped.row_version;
  for (const l of swapped.lines) row = (await as('patch', `/v1/quotes/${quote.id}/lines/${l.id}`, { rowVersion: row, unitPrice: '14.00' }).expect(200)).body.version.row_version;
  const done = (await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: row })).version;
  // Another material is for a manager to allow, and for the buyer to know.
  await s.api('post', `/v1/quotes/${quote.id}/approve`, { version: done.version, rowVersion: done.row_version }).expect(201);
  const { token } = await post(`/v1/quotes/${quote.id}/buyer-link`);
  const page = (await request(s.app.getHttpServer()).get(`/v1/buyer-links/${token}`).expect(200)).body;
  const shown = page.lines.find((l: any) => l.sku === 'HB-316');
  expect(shown.differs).toMatch(/304/);
  expect(shown.differs).toMatch(/316/);
  expect((await get(`/v1/quotes/${quote.id}`)).version.lines.find((l: any) => l.id === line.id).differs).toBe(shown.differs);
  expect(page.lines.filter((l: any) => l.sku !== 'HB-316').every((l: any) => l.differs === null)).toBe(true);
});

it('lets a rep say what an item outside the catalog is called', async () => {
  const { quote } = await asked('Pat <pat@buyerco.test>', 'Special', 'Please quote\n3) 40 EA special machined bracket per drawing 7\n');
  const done = await settle(quote.id, () => ({ description: 'Machined bracket, drawing 7', qty: '40', uom: 'EA', unitPrice: '25.00' }));
  expect(done.lines[0].description_snapshot).toBe('Machined bracket, drawing 7');
  const { token } = await post(`/v1/quotes/${quote.id}/buyer-link`);
  const page = (await request(s.app.getHttpServer()).get(`/v1/buyer-links/${token}`).expect(200)).body;
  expect(page.lines[0].description).toBe('Machined bracket, drawing 7');
  // A new version keeps it.
  expect((await post(`/v1/quotes/${quote.id}/new-version`)).version.lines[0].description_snapshot).toBe('Machined bracket, drawing 7');
});

it('takes the buyer of a pasted request from the text, and never the rep', async () => {
  const paste = async (subject: string, bodyText: string) => {
    const uploadId = crypto.randomUUID();
    const add = () => post(`/v1/rfqs/upload/${uploadId}/complete`, { subject, bodyText, files: [] });
    for (let i = 0; i < 100; i++) {
      const [id] = (await add()).rfqIds;
      const detail = id && (await get(`/v1/rfqs/${id}`));
      if (detail?.quote) return detail;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('No quote was made');
  };
  const plain = await paste('Phone call', 'Please quote\n100 EA HB-304\n');
  expect(plain.buyer).toEqual({ name: null, address: null });
  expect(plain.quote.version.header).toMatchObject({ contactName: null, contactEmail: null });

  const forwarded = await paste('Pasted', 'From: Pat Jones <pat@buyerco.test>\nSent: Monday\nSubject: Bolts\n\nPlease quote\n100 EA HB-316\n');
  expect(forwarded.buyer).toEqual({ name: 'Pat Jones', address: 'pat@buyerco.test' });
  expect(forwarded.rfq.header.customerGuess).toMatchObject({ name: 'BuyerCo' });
});

it('writes to the buyer like a person', async () => {
  const { quote, rfq, version } = await asked('Pat Jones <pat@buyerco.test>', 'Words');
  const text = (await settle(quote.id, () => ({ unitPrice: '10.00' }))) && (await get(`/v1/quotes/${quote.id}/reply-text`)).text;
  expect(text).toContain('Hi Pat,');
  expect(text).toMatch(/\$1,000\.00/);
  expect(text).toMatch(/good until [A-Z][a-z]+ \d{1,2}, \d{4}/);
  expect(text).not.toMatch(/\(s\)|v1|TBD|\d{4}-\d\d-\d\d/);
  expect(version.lines).toHaveLength(1);
  expect(rfq.id).toBeTruthy();
});
