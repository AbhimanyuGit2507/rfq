import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { NOT_ABOUT_A_REQUEST, requestKindOf } from '../src/modules/auth/request-visibility.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { FollowupsService } from '../src/modules/followups/followups.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
const PASSWORD = 'RepPass12345!';
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
type Method = 'get' | 'post' | 'patch' | 'delete';

async function signIn(email: string, password: string) {
  const server = s.app.getHttpServer();
  const res = await request(server).post('/v1/auth/login').send({ email, password }).expect(200);
  const cookie = res.headers['set-cookie'] as unknown as string[];
  return (method: Method, url: string, body?: object) => {
    const r = request(server)[method](url).set('Cookie', cookie).set('X-CSRF-Token', res.body.csrfToken as string);
    return body ? r.send(body) : r;
  };
}

async function addRep(email: string) {
  const id = crypto.randomUUID();
  await inTenant((tx) => tx.user.create({ data: { id, tenant_id: TENANT, name: email, email, role: 'rep' } }));
  await s.get(PlatformService).createIdentity(id, TENANT, email, await s.get(AuthService).hashPassword(PASSWORD));
  return { id, api: await signIn(email, PASSWORD) };
}

let rfqId: string;
let quoteId: string;
let quoteNumber: string;

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'erp_item_id,sku,name,stock_uom,list_price,standard_cost',
      'I1,HB-050-13-200-304,HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL,EA,1.25,0.55',
    ].join('\n'),
  );
  const res = await s.quoteFor({
    from: 'buyer@customer.test',
    subject: 'RFQ bolts',
    body: 'Please quote:\n100 ea 1/2-13 x 2 hex bolt 304 stainless',
  });
  rfqId = res.rfq.rfq.id;
  quoteId = res.quote.id;
  quoteNumber = res.quote.quote_number;
});
afterAll(async () => s?.close());

describe('a rep limited to their own requests', () => {
  it('cannot reach a colleague’s request, quote, order or follow-up by link, and still sees their own', async () => {
    const owner = await addRep('owner@acme.test');
    const other = await addRep('other@acme.test');
    await s.api('patch', '/v1/settings', { repViewAll: false }).expect(200);
    await s.api('post', `/v1/rfqs/${rfqId}/assign`, { ownerUserId: owner.id }).expect(201);

    const { orderId, followupId } = await inTenant(async (tx) => {
      const order = await tx.inboundOrder.create({ data: { tenant_id: TENANT, rfq_id: rfqId, quote_id: quoteId } });
      const f = await tx.followup.create({
        data: { tenant_id: TENANT, quotation_id: quoteId, step: 50, due_at: new Date(Date.now() + 9e8) },
      });
      return { orderId: order.id, followupId: f.id };
    });

    const line = crypto.randomUUID();
    const routes: Array<[Method, string, object?]> = [
      ['get', `/v1/rfqs/${rfqId}`],
      ['get', `/v1/rfqs/${rfqId}/source/${line}`],
      ['post', `/v1/rfqs/${rfqId}/assign`, { ownerUserId: other.id }],
      ['post', `/v1/rfqs/${rfqId}/close`],
      ['get', `/v1/quotes/${quoteId}`],
      ['get', `/v1/quotes/${quoteId}/versions/1`],
      ['get', `/v1/quotes/${quoteId}/reply-text`],
      ['patch', `/v1/quotes/${quoteId}/lines/${line}`, { qty: '1' }],
      ['post', `/v1/quotes/${quoteId}/buyer-link`, {}],
      ['get', `/v1/quotes/${quoteId}/writes`],
      ['get', `/v1/orders/${orderId}`],
      ['post', `/v1/orders/${orderId}/approve`],
      ['post', `/v1/followups/${followupId}/cancel`],
    ];
    for (const [method, url, body] of routes) {
      const res = await other.api(method, url, body);
      expect(`${method} ${url} ${res.status}`).toBe(`${method} ${url} 404`);
    }
    expect((await other.api('get', '/v1/orders').expect(200)).body.items).toEqual([]);
    expect((await other.api('get', '/v1/followups').expect(200)).body.items).toEqual([]);

    await owner.api('get', `/v1/rfqs/${rfqId}`).expect(200);
    await owner.api('get', `/v1/quotes/${quoteId}`).expect(200);
    await owner.api('get', `/v1/orders/${orderId}`).expect(200);
    expect((await owner.api('get', '/v1/orders').expect(200)).body.items).toHaveLength(1);
    expect((await owner.api('get', '/v1/followups').expect(200)).body.items).toHaveLength(1);
    await s.api('get', `/v1/quotes/${quoteId}`).expect(200);

    // Unassigned work is shared, and so is everything once the setting is on.
    await s.api('post', `/v1/rfqs/${rfqId}/assign`, { ownerUserId: null }).expect(201);
    await other.api('get', `/v1/quotes/${quoteId}`).expect(200);
    await s.api('post', `/v1/rfqs/${rfqId}/assign`, { ownerUserId: owner.id }).expect(201);
    await other.api('get', `/v1/quotes/${quoteId}`).expect(404);
    await s.api('patch', '/v1/settings', { repViewAll: true }).expect(200);
    await other.api('get', `/v1/quotes/${quoteId}`).expect(200);
    await inTenant(async (tx) => {
      await tx.inboundOrder.delete({ where: { id: orderId } });
      await tx.followup.delete({ where: { id: followupId } });
    });
  });

  it('has a decision for every route that names a record', () => {
    const controllers = Reflect.getMetadata('controllers', AppModule) as Array<{ prototype: Record<string, unknown> }>;
    const undecided: string[] = [];
    for (const c of controllers) {
      const base = Reflect.getMetadata('path', c) as string;
      for (const name of Object.getOwnPropertyNames(c.prototype)) {
        const handler = c.prototype[name];
        const path = typeof handler === 'function' ? (Reflect.getMetadata('path', handler) as string | undefined) : undefined;
        if (path === undefined || !path.includes(':')) continue;
        if (Reflect.getMetadata('cd_is_public', handler as object)) continue;
        const full = `/${base}/${path}`.replace(/\/+/g, '/');
        if (!requestKindOf(full) && !NOT_ABOUT_A_REQUEST.some((p) => full.startsWith(p))) undecided.push(full);
      }
    }
    expect(undecided).toEqual([]);
  });
});

describe('setting a password', () => {
  const token = (url: string) => new URL(url).hash.slice(1);
  const server = () => s.app.getHttpServer();
  const check = (t: string) => request(server()).post('/v1/auth/password-link/check').send({ token: t });
  const use = (t: string, password: string) => request(server()).post('/v1/auth/password-link/use').send({ token: t, password });

  it('lets an invited person in through a link that works once', async () => {
    const created = await s.api('post', '/v1/users', { name: 'Ina', email: 'ina@acme.test', role: 'rep' }).expect(201);
    expect(created.body.status).toBe('invited');
    const t = token(created.body.passwordLink.url);
    expect((await check(t).expect(200)).body).toMatchObject({ email: 'ina@acme.test', workspace: 'Acme Fasteners' });

    await use(t, 'short').expect(400);
    await use(t, 'a-long-password-1').expect(200);
    await use(t, 'another-password-2').expect(410);
    await check(t).expect(410);
    const api = await signIn('ina@acme.test', 'a-long-password-1');
    await api('get', '/v1/auth/me').expect(200);
    const users = (await s.api('get', '/v1/users').expect(200)).body.items as Array<{ id: string; status: string }>;
    expect(users.find((u) => u.id === created.body.id)?.status).toBe('active');

    // A reset replaces older links, and ends the sessions opened with the old password.
    const first = await s.api('post', `/v1/users/${created.body.id}/password-link`).expect(201);
    const second = await s.api('post', `/v1/users/${created.body.id}/password-link`).expect(201);
    await use(token(first.body.url), 'a-long-password-3').expect(410);
    await use(token(second.body.url), 'a-long-password-3').expect(200);
    await api('get', '/v1/auth/me').expect(401);
    await request(server()).post('/v1/auth/login').send({ email: 'ina@acme.test', password: 'a-long-password-1' }).expect(401);

    const third = await s.api('post', `/v1/users/${created.body.id}/password-link`).expect(201);
    await s.api('patch', `/v1/users/${created.body.id}`, { status: 'disabled' }).expect(200);
    await use(token(third.body.url), 'a-long-password-4').expect(410);
    await s.api('post', `/v1/users/${created.body.id}/password-link`).expect(409);
    await check('0'.repeat(64)).expect(410);

    // Nobody can lock the last admin out by accident.
    const me = (await s.api('get', '/v1/auth/me').expect(200)).body.user.id;
    await s.api('patch', `/v1/users/${me}`, { status: 'disabled' }).expect(400);
    await s.api('patch', `/v1/users/${me}`, { role: 'rep' }).expect(400);
  });

  it('says so when the email is taken, and leaves nobody half created', async () => {
    await s.api('post', '/v1/users', { name: 'X', email: 'dup@acme.test', role: 'rep' }).expect(201);
    await s.api('post', '/v1/users', { name: 'Y', email: 'DUP@acme.test', role: 'rep' }).expect(409);
    const other = crypto.randomUUID();
    await s.get(PlatformService).createTenant({ id: other, slug: 'other', name: 'Other' });
    await s.get(PlatformService).createIdentity(crypto.randomUUID(), other, 'elsewhere@x.test', null);
    await s.api('post', '/v1/users', { name: 'Z', email: 'elsewhere@x.test', role: 'rep' }).expect(409);
    const users = (await s.api('get', '/v1/users').expect(200)).body.items as Array<{ email: string }>;
    expect(users.some((u) => u.email === 'elsewhere@x.test')).toBe(false);
  });
});

describe('follow-ups', () => {
  const states = () =>
    inTenant(async (tx) =>
      (await tx.followup.findMany({ where: { quotation_id: quoteId }, orderBy: { step: 'asc' } })).map(
        (f) => `${f.step} ${f.status} ${f.cancelled_reason ?? ''}`.trim(),
      ),
    );
  const schedule = () => inTenant((tx) => s.get(FollowupsService).scheduleForSentQuote(tx, TENANT, quoteId));

  it('stop when the buyer replies, but not for an automatic reply or a colleague', async () => {
    await schedule();
    const all = ['3 scheduled', '7 scheduled', '14 scheduled'];
    await s.sendMail({ from: 'admin@acme.test', subject: `Re: ${quoteNumber}`, body: 'Chased them by phone.' });
    await s.sendMail({ from: 'buyer@customer.test', subject: `Automatic reply: ${quoteNumber}`, body: 'I am out until Monday.' });
    await s.sendMail({
      from: 'buyer@customer.test',
      subject: `Re: ${quoteNumber}`,
      body: 'On leave.',
      headers: ['Auto-Submitted: auto-replied'],
    });
    expect(await states()).toEqual(all);

    await s.sendMail({ from: 'buyer@customer.test', subject: `Re: ${quoteNumber}`, body: 'Thanks, we will decide this week.' });
    expect(await states()).toEqual(all.map((x) => x.replace('scheduled', 'cancelled buyer_replied')));

    // Sending a revised quote starts them again.
    await schedule();
    expect(await states()).toEqual(all);
  });
});

describe('the lowest margin', () => {
  it('uses the value saved in Settings', async () => {
    const save = (value: string, key = 'margin.floor') =>
      s.api('patch', '/v1/thresholds', { items: [{ key, scope: 'tenant', scopeRef: '', value }] });
    await save('0.9').expect(200);
    const res = await s.quoteFor({ from: 'b2@customer.test', subject: 'RFQ 2', body: '55 ea 1/2-13 x 2 hex bolt 304 stainless' });
    const codes = (res.version.exceptions as Array<{ code: string }>).map((e) => e.code);
    expect(codes).toContain('MARGIN_FLOOR_BREACH');
    await save('15').expect(400);
    await save('0.2', 'margin_floor').expect(400);
  });
});

it('lets the company say which time zone it is in', async () => {
  await s.api('patch', '/v1/settings', { timezone: 'America/Denver' }).expect(200);
  expect((await s.api('get', '/v1/settings').expect(200)).body.timezone).toBe('America/Denver');
  for (const timezone of ['Mars/Olympus', '+05:00', '']) await s.api('patch', '/v1/settings', { timezone }).expect(400);
});
