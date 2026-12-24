import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

const CATALOG = [
  'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
  'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,,,0.5225,0.30',
  'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,,,0.71,0.45',
  'HB-LONG,A3,Hex Bolt 1/2-13 x 3 304 Stainless Steel,fasteners,EA,,,0.80,0.50',
].join('\n');

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(CATALOG);
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

const anyone = () => request(stack.app.getHttpServer());

describe('a buyer who answers', () => {
  let quoteId: string;
  let token: string;

  beforeAll(async () => {
    await stack.api('patch', '/v1/settings', { branding: { companyName: 'Acme Fasteners', address: '1 Mill Rd' } }).expect(200);
    const { quote, version } = await stack.quoteFor({
      from: 'Pat <pat@buyerco.test>',
      subject: 'RFQ 9',
      body: 'Please quote\n200 ea 1/2-13 x 2 304 SS hex bolt\n',
    });
    quoteId = quote.id;
    await stack.api('post', `/v1/quotes/${quoteId}/submit`, { rowVersion: version.row_version }).expect(201);
    token = (await stack.api('post', `/v1/quotes/${quoteId}/buyer-link`).expect(201)).body.token;
  });

  it('sees who is selling and a price that adds up', async () => {
    const view = await anyone().get(`/v1/buyer-links/${token}`).expect(200);
    expect(view.body.seller).toMatchObject({ name: 'Acme Fasteners', address: '1 Mill Rd' });
    expect(view.body.seller.repEmail).toBeTruthy();
    const [line] = view.body.lines;
    expect(Number(line.unitPrice) * 200).toBeCloseTo(Number(line.extendedPrice), 2);
    expect(JSON.stringify(view.body)).not.toMatch(/cost|margin/i);
  });

  it('has to say who they are to accept, and to write something to ask', async () => {
    await anyone().post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept' }).expect(400);
    await anyone().post(`/v1/buyer-links/${token}/respond`).send({ action: 'comment', note: '  ' }).expect(400);
  });

  it('is heard: the rep is alerted and every message is kept', async () => {
    await anyone()
      .post(`/v1/buyer-links/${token}/respond`)
      .send({ action: 'comment', buyerName: 'Pat', note: 'Can you ship Friday?' })
      .expect(201);
    await anyone().post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(201);

    const replies = await stack.api('get', `/v1/quotes/${quoteId}/buyer-responses`).expect(200);
    expect(replies.body.items.map((r: { action: string; note: string | null }) => [r.action, r.note])).toEqual([
      ['accept', null],
      ['comment', 'Can you ship Friday?'],
    ]);
    const alerts = await stack.api('get', '/v1/notifications').expect(200);
    const kinds = alerts.body.items.map((n: { kind: string }) => n.kind);
    expect(kinds).toContain('buyer.question');
    expect(kinds).toContain('buyer.accepted');
    expect(alerts.body.unread).toBeGreaterThanOrEqual(2);

    await stack.api('post', '/v1/notifications/read', {}).expect(201);
    expect((await stack.api('get', '/v1/notifications').expect(200)).body.unread).toBe(0);
  });
});

describe('setup', () => {
  it('ticks off what is already there', async () => {
    const setup = await stack.api('get', '/v1/settings/setup').expect(200);
    const done = Object.fromEntries(setup.body.steps.map((s: { id: string; done: boolean }) => [s.id, s.done]));
    expect(done).toMatchObject({ company: true, catalog: true, customers: true, request: true, quote: true, team: false });
  });

  it('refuses a logo that is not a small picture', async () => {
    await stack.api('patch', '/v1/settings', { branding: { logoDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' } }).expect(400);
  });
});

describe('substitutes', () => {
  it('offers the same size in another material, and never another length', async () => {
    const found = await stack.api('get', '/v1/catalog/search?q=HB-304').expect(200);
    const id = found.body.items.find((i: { sku: string }) => i.sku === 'HB-304').id;
    const subs = await stack.api('get', `/v1/catalog/items/${id}/substitutes`).expect(200);
    expect(subs.body.items.map((i: { sku: string }) => i.sku)).toEqual(['HB-316']);
    expect(subs.body.items[0].reason).toContain('316');
  });
});
