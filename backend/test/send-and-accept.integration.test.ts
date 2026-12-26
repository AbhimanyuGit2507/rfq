import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MailService } from '../src/modules/mail/mail.service.js';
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

  it('does not send prices that have run out', async () => {
    // An approved quote cannot be changed, so the day changes here. The sign-in would run out too, hence without HTTP.
    const account = await stack.get(TenancyService).withTenant(TENANT, (tx) => tx.mailAccount.findFirstOrThrow());
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 86_400_000);
    const late = stack.get(MailService).sendQuote({ tenantId: TENANT, userId: account.user_id } as never, quoteId, email());
    await expect(late).rejects.toThrow(/expired/);
    clock.mockRestore();
    expect(google.sent).toHaveLength(0);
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
    const accept = (poNumber: string) => request(stack.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat', poNumber });
    // QuickBooks takes 25 characters, so a longer one would only fail later, when nobody can ask the buyer.
    await accept('P'.repeat(26)).expect(400);
    await accept(' 4500-1182 ').expect(201);
  });

  it('leaves an order to check when the buyer accepts', async () => {
    const orders = await stack.api('get', '/v1/orders').expect(200);
    expect(orders.body.items).toHaveLength(1);
    expect(orders.body.items[0]).toMatchObject({ quote_id: quoteId, status: 'pending_review', buyer_po_number: '4500-1182', header: { source: 'buyer_acceptance', acceptedBy: 'Pat', buyerReference: '4500-1182' } });
    const { items: answers } = (await stack.api('get', `/v1/quotes/${quoteId}/buyer-responses`).expect(200)).body;
    expect(answers[0]).toMatchObject({ action: 'accept', note: 'PO 4500-1182' });
    expect(orders.body.items[0].lines).toHaveLength(1);
    expect(Number(orders.body.items[0].lines[0].unit_price)).toBe(0.71);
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

describe('an acceptance that has gone stale', () => {
  const anyone = () => request(stack.app.getHttpServer());
  const get = async (path: string) => (await stack.api('get', path).expect(200)).body;
  const ordersOf = async (id: string) => (await get('/v1/orders')).items.filter((o: { quote_id: string }) => o.quote_id === id);
  const linkFor = async (id: string) => (await stack.api('post', `/v1/quotes/${id}/buyer-link`).expect(201)).body.token as string;
  const answer = (token: string, over: object) => anyone().post(`/v1/buyer-links/${token}/respond`).send(over);
  const submit = async (id: string) => {
    const { version } = await get(`/v1/quotes/${id}`);
    await stack.api('post', `/v1/quotes/${id}/submit`, { rowVersion: version.row_version }).expect(201);
    await stack.api('post', `/v1/quotes/${id}/mark-sent`).expect(201);
  };
  let id: string;

  it('is replaced when the quote is revised and accepted again', async () => {
    const made = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ 3', body: 'Please quote\n50 ea 1/2-13 x 2 316 SS hex bolt\n' });
    id = made.quote.id;
    await submit(id);
    await answer(await linkFor(id), { action: 'accept', buyerName: 'Pat' }).expect(201);
    expect(await ordersOf(id)).toEqual([expect.objectContaining({ quote_version: 1, status: 'pending_review' })]);

    await stack.api('post', `/v1/quotes/${id}/new-version`).expect(201);
    expect(await ordersOf(id)).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    const { version } = await get(`/v1/quotes/${id}`);
    await stack.api('patch', `/v1/quotes/${id}/lines/${version.lines[0].id}`, { rowVersion: version.row_version, qty: '75' }).expect(200);
    await submit(id);
    await answer(await linkFor(id), { action: 'accept', buyerName: 'Pat' }).expect(201);
    const live = (await ordersOf(id)).filter((o: { status: string }) => o.status !== 'cancelled');
    expect(live).toEqual([expect.objectContaining({ quote_version: 2 })]);
    expect(Number(live[0].lines[0].qty)).toBe(75);
  });

  it('stays, and blocks a second sales order, once it has been exported', async () => {
    const [order] = (await ordersOf(id)).filter((o: { status: string }) => o.status === 'pending_review');
    await stack.api('post', `/v1/orders/${order.id}/approve`).expect(201);
    const written = await stack.api('post', `/v1/orders/${order.id}/write`).expect(201);
    expect(written.body.status).toBe('EXPORTED');

    const { quotation } = await get(`/v1/quotes/${id}`);
    await stack.deliver({
      from: 'Pat <pat@buyerco.test>',
      subject: 'Purchase Order PO-9',
      body: `Please ship against quote ${quotation.quote_number}\n75 ea 1/2-13 x 2 316 SS hex bolt\n`,
    });
    let po: { id: string } | undefined;
    for (let i = 0; i < 100 && !po; i++) {
      await new Promise((r) => setTimeout(r, 200));
      po = (await ordersOf(id)).find((o: { header: { source?: string } }) => o.header.source !== 'buyer_acceptance');
    }
    expect(po).toBeDefined();
    expect((await ordersOf(id)).find((o: { id: string }) => o.id === order.id).status).toBe('approved');
    await stack.api('post', `/v1/orders/${po!.id}/approve`).expect(201);
    const second = await stack.api('post', `/v1/orders/${po!.id}/write`).expect(409);
    expect(second.body.error.message).toContain('already written or exported');
  });

  it('cannot be made from a quote marked lost', async () => {
    const made = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ 4', body: 'Please quote\n10 ea 1/2-13 x 2 316 SS hex bolt\n' });
    await submit(made.quote.id);
    const token = await linkFor(made.quote.id);
    await stack.api('post', `/v1/quotes/${made.quote.id}/outcome`, { outcome: 'lost', reason: 'price' }).expect(201);
    await answer(token, { action: 'accept', buyerName: 'Pat' }).expect(409);
    expect(await ordersOf(made.quote.id)).toEqual([]);
  });

  it('does not send twice when the provider may already have the email', async () => {
    const made = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ 5', body: 'Please quote\n20 ea 1/2-13 x 2 316 SS hex bolt\n' });
    await submit(made.quote.id);
    const message = email();
    google.fail = true;
    await stack.api('post', `/v1/quotes/${made.quote.id}/send-email`, message).expect(409);
    google.fail = false;
    const sent = google.sent.length;
    const again = await stack.api('post', `/v1/quotes/${made.quote.id}/send-email`, message).expect(409);
    expect(again.body.error.message).toContain('Sent folder');
    expect(google.sent).toHaveLength(sent);
  });
});
