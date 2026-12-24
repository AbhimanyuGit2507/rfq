import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

const CATALOG = [
  'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
  'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,,,0.71,0.45',
].join('\n');

/** Stands in for Google: nothing leaves the machine. */
const google = { sent: [] as string[], fail: false, refreshed: 0 };
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://oauth2.googleapis.com/token')) {
    const grant = new URLSearchParams(String(init?.body)).get('grant_type');
    if (grant === 'refresh_token') google.refreshed++;
    const idToken = `x.${Buffer.from(JSON.stringify({ email: 'rep@acme.test' })).toString('base64url')}.y`;
    // Already expired, so the first send has to refresh it.
    return Response.json({ access_token: `a-${grant}`, refresh_token: 'r', expires_in: grant === 'refresh_token' ? 3600 : 0, id_token: idToken });
  }
  if (url.startsWith('https://gmail.googleapis.com/')) {
    if (google.fail) return new Response('{}', { status: 500 });
    google.sent.push(Buffer.from((JSON.parse(String(init?.body)) as { raw: string }).raw, 'base64url').toString());
    return Response.json({ id: 'm1' });
  }
  return realFetch(input, init);
});

let stack: Stack;
let quoteId: string;

beforeAll(async () => {
  stack = await startStack({ GOOGLE_OAUTH_CLIENT_ID: 'client', GOOGLE_OAUTH_CLIENT_SECRET: 'secret' });
  await stack.importCatalog(CATALOG);
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  const { quote, version } = await stack.quoteFor({
    from: 'Pat <pat@buyerco.test>',
    subject: 'RFQ 1',
    body: 'Please quote\n200 ea 1/2-13 x 2 316 SS hex bolt\n',
  });
  quoteId = quote.id;
  await stack.api('post', `/v1/quotes/${quoteId}/submit`, { rowVersion: version.row_version }).expect(201);
});
afterAll(async () => {
  await stack?.close();
  vi.unstubAllGlobals();
});

const text = (mime: string) => Buffer.from(mime.split('Content-Transfer-Encoding: base64\r\n\r\n')[1]!.split('\r\n--')[0]!, 'base64').toString();
const email = (over: object = {}) => ({
  to: 'pat@buyerco.test',
  subject: 'Your quote',
  body: 'Hi Pat\n\nAccept here: {link}',
  idempotencyKey: crypto.randomUUID(),
  ...over,
});

describe('sending from a rep’s own mailbox', () => {
  it('says so when no mailbox is connected', async () => {
    const res = await stack.api('post', `/v1/quotes/${quoteId}/send-email`, email()).expect(409);
    expect(res.body.error.message).toContain('Connect your email');
  });

  it('connects only with the sign-in this person started', async () => {
    const { body } = await stack.api('post', '/v1/mail/connect', { provider: 'google' }).expect(201);
    const state = new URL(body.url).searchParams.get('state')!;
    await stack.api('post', '/v1/mail/callback', { code: 'c', state: `${state.slice(0, -4)}AAAA` }).expect(400);
    const done = await stack.api('post', '/v1/mail/callback', { code: 'c', state }).expect(201);
    expect(done.body.account).toMatchObject({ address: 'rep@acme.test', status: 'connected' });
    const stored = await stack.get(TenancyService).withTenant(TENANT, (tx) => tx.mailAccount.findFirst());
    expect(Buffer.from(stored!.tokens_enc).toString()).not.toContain('refresh_token');
  });

  it('keeps the quote unsent when the provider refuses', async () => {
    google.fail = true;
    await stack.api('post', `/v1/quotes/${quoteId}/send-email`, email()).expect(409);
    google.fail = false;
    expect((await stack.api('get', `/v1/quotes/${quoteId}`).expect(200)).body.quotation.status).toBe('approved');
  });

  it('sends once with the PDF and a working link, and marks the quote sent', async () => {
    const draft = await stack.api('get', `/v1/quotes/${quoteId}/email-draft`).expect(200);
    expect(draft.body.to).toBe('pat@buyerco.test');
    expect(draft.body.body).toContain('{link}');

    const message = email();
    await stack.api('post', `/v1/quotes/${quoteId}/send-email`, message).expect(201);
    await stack.api('post', `/v1/quotes/${quoteId}/send-email`, message).expect(201);
    expect(google.sent).toHaveLength(1);
    expect(google.refreshed).toBeGreaterThanOrEqual(1);
    expect(google.sent[0]).toContain('To: pat@buyerco.test');
    expect(google.sent[0]).toContain('application/pdf');
    expect((await stack.api('get', `/v1/quotes/${quoteId}`).expect(200)).body.quotation.status).toBe('sent');

    const token = text(google.sent[0]!).match(/\/q\/([a-f0-9]+)/)![1]!;
    await request(stack.app.getHttpServer()).get(`/v1/buyer-links/${token}`).expect(200);
    await request(stack.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);
  });

  it('leaves an order to check when the buyer accepts', async () => {
    const orders = await stack.api('get', '/v1/orders').expect(200);
    expect(orders.body.items).toHaveLength(1);
    expect(orders.body.items[0]).toMatchObject({ quote_id: quoteId, status: 'pending_review', header: { source: 'buyer_acceptance', acceptedBy: 'Pat' } });
    expect(orders.body.items[0].lines).toHaveLength(1);
    await stack.api('post', `/v1/orders/${orders.body.items[0].id}/approve`).expect(201);
  });
});

describe('what was sent is remembered', () => {
  it('shows the customer’s usual items and their last price', async () => {
    const customers = await stack.api('get', '/v1/customers').expect(200);
    const detail = await stack.api('get', `/v1/customers/${customers.body.items[0].id}`).expect(200);
    expect(detail.body.history).toHaveLength(1);
    expect(detail.body.history[0]).toMatchObject({ order_count: 1, catalog_item: { sku: 'HB-316' } });
    expect(Number(detail.body.history[0].last_qty)).toBe(200);
    expect(detail.body.quotes).toHaveLength(1);

    const next = await stack.quoteFor({
      from: 'Pat <pat@buyerco.test>',
      subject: 'RFQ 2',
      body: 'Please quote\n100 ea 1/2-13 x 2 316 SS hex bolt\n',
    });
    const memory = await stack.api('get', `/v1/quotes/${next.quote.id}/price-memory`).expect(200);
    expect(memory.body.lines[0].last).toMatchObject({ won: true });
    expect(Number(memory.body.lines[0].last.unitPrice)).toBe(0.71);
    expect(memory.body.lines[0].peers).toBeNull();
  });

  it('replays the sent request and agrees with it, saving nothing', async () => {
    const before = await stack.get(TenancyService).withTenant(TENANT, (tx) => tx.stageRun.count());
    const res = await stack.api('post', '/v1/reports/replay', {}).expect(201);
    expect(res.body.total).toBe(1);
    expect(res.body.quotes[0].lines).toEqual([expect.objectContaining({ result: 'same', sentSku: 'HB-316', priceDiffers: false })]);
    expect(await stack.get(TenancyService).withTenant(TENANT, (tx) => tx.stageRun.count())).toBe(before);
  });
});
