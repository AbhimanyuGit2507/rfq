import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { saveOperator } from '../src/modules/operator/save-operator.js';
import { PlanService } from '../src/modules/billing/plan.service.js';
import { RecoveryService } from '../src/modules/admin/recovery.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { type FakeSmtp, fakeSmtp } from './fake-smtp.js';
import { PASSWORD, type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
let smtp: FakeSmtp;
let op: { password: string; secret: string };
let signedIn: { cookie: string[]; csrf: string };
const EMAIL = 'owner@counterdesk.test';
const http = () => request(s.app.getHttpServer());
/** Each code works once, so tests take the neighbours of the current one, which are accepted as well. */
const code = (step = 0) => new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(op.secret) }).generate({ timestamp: Date.now() + step * 30_000 });
const as = (method: 'get' | 'post' | 'patch' | 'delete', url: string, body?: object) => {
  const r = http()[method](`/v1/operator${url}`).set('Cookie', signedIn.cookie).set('X-CSRF-Token', signedIn.csrf);
  return body ? r.send(body) : r;
};
const row = async (id: string) => (await as('get', '/overview').expect(200)).body.workspaces.find((w: any) => w.id === id);
const login = (body: object) => http().post('/v1/operator/login').send(body);
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  smtp = await fakeSmtp();
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`, MAIL_FROM: 'Counterdesk <hello@counterdesk.test>', PILOT_REQUESTS_TO: 'pilots@counterdesk.test' });
  op = await saveOperator(s.get(PlatformService), { email: EMAIL, name: 'Owner' });
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

describe('signing in as an operator', () => {
  it('needs the password and a code together, and never says which was wrong', async () => {
    const said = new Set<string>();
    for (const body of [
      { email: EMAIL, password: 'wrong-password', code: code() },
      { email: EMAIL, password: op.password, code: '000000' },
      { email: 'nobody@counterdesk.test', password: op.password, code: code() },
    ]) said.add((await login(body).expect(401)).body.error.message);
    expect(said.size).toBe(1);
    await login({ email: EMAIL, password: op.password }).expect(400);

    const used = code();
    const ok = await login({ email: EMAIL, password: op.password, code: used }).expect(200);
    const cookie = ok.headers['set-cookie'] as unknown as string[];
    expect(cookie[0]).toMatch(/^cd_operator=.*Path=\/v1\/operator.*HttpOnly.*SameSite=Strict/);
    signedIn = { cookie, csrf: ok.body.csrfToken };
    // The same code does not work a second time.
    await login({ email: EMAIL, password: op.password, code: used }).expect(401);
  });

  it('cannot be blocked for the operator by someone who only knows the address', async () => {
    const { id } = (await s.get(PlatformService).lookupOperator(EMAIL))!;
    for (let i = 0; i < 8; i++) await s.get(PlatformService).recordOperatorLogin(id, false);
    await login({ email: EMAIL, password: 'wrong-password', code: '000000' }).expect(401);
    expect((await s.get(PlatformService).lookupOperator(EMAIL))!.locked).toBe(false);
    // Whoever has the password as well and guesses codes is stopped.
    await login({ email: EMAIL, password: op.password, code: '000000' }).expect(401);
    expect((await s.get(PlatformService).lookupOperator(EMAIL))!.locked).toBe(true);
    await s.get(PlatformService).recordOperatorLogin(id, true);
  });

  it('is a door of its own: neither sign-in opens the other', async () => {
    await s.api('get', '/v1/operator/overview').expect(401);
    await http().get('/v1/operator/overview').expect(401);
    await http().get('/v1/rfqs').set('Cookie', signedIn.cookie).expect(401);
    const asCustomer = signedIn.cookie.map((c) => c.replace('cd_operator', 'cd_session'));
    await http().get('/v1/rfqs').set('Cookie', asCustomer).expect(401);
    await http().post('/v1/operator/login').send({ email: 'admin@acme.test', password: PASSWORD, code: '123456' }).expect(401);
  });

  it('asks for the token on every change', async () => {
    await http().post(`/v1/operator/workspaces/${TENANT}/suspend`).set('Cookie', signedIn.cookie).send({ name: 'Acme Fasteners' }).expect(403);
  });
});

describe('a customer, from the request to the end', () => {
  let id: string;

  it('starts as a pilot request that is kept', async () => {
    await http().post('/v1/pilot-requests').send({ name: 'Dana Ruiz', email: 'dana@harbor.test', company: 'Harbor Marine', erp: 'Odoo', note: 'Bolts' }).expect(204);
    const { items } = (await as('get', '/pilot-requests').expect(200)).body;
    expect(items[0]).toMatchObject({ company: 'Harbor Marine', email: 'dana@harbor.test', status: 'new' });
    await as('patch', `/pilot-requests/${items[0].id}`, { status: 'talking' }).expect(200);

    const made = await as('post', '/workspaces', {
      name: 'Harbor Marine', adminName: 'Dana Ruiz', adminEmail: 'dana@harbor.test', buyerAddress: 'quotes@harbor.test', plan: 'pilot', pilotRequestId: items[0].id,
    }).expect(201);
    id = made.body.id;
    expect(made.body).toMatchObject({ emailed: true, intakeAddress: expect.stringMatching(/^harbor-marine-/) });
    // The invitation is theirs. It is not shown here when it went out by email.
    expect(made.body.passwordLink).toBeUndefined();
    expect(await smtp.mailTo('dana@harbor.test')).toMatch(/set-password#/);
    expect((await as('get', '/pilot-requests').expect(200)).body.items[0]).toMatchObject({ status: 'customer', workspaceId: id });
    expect(await row(id)).toMatchObject({ name: 'Harbor Marine', plan: 'pilot', state: 'running', included: 300 });
    expect((await row(id)).endsAt.slice(0, 10)).toBe(day(60));
  });

  it('is refused for an address that signs in already, with the reason', async () => {
    const res = await as('post', '/workspaces', { name: 'Again', adminName: 'D', adminEmail: 'dana@harbor.test', buyerAddress: 'q@harbor.test', plan: 'pilot' }).expect(409);
    expect(res.body.error.message).toMatch(/already signs in/);
  });

  it('is refused while the same person or name is with a paused customer, and leaves nothing behind', async () => {
    await as('post', `/workspaces/${id}/suspend`, { name: 'Harbor Marine' }).expect(200);
    const count = async () => (await as('get', '/overview').expect(200)).body.workspaces.length;
    const before = await count();
    const res = await as('post', '/workspaces', { name: 'New Harbor', adminName: 'D', adminEmail: 'dana@harbor.test', buyerAddress: 'q@harbor.test', plan: 'pilot' }).expect(409);
    expect(res.body.error.message).toMatch(/already signs in/);
    expect(await count()).toBe(before);
    // Two companies may have one name.
    await as('post', '/workspaces', { name: 'Harbor Marine', adminName: 'Kim', adminEmail: 'kim@harbor2.test', buyerAddress: 'q@harbor2.test', plan: 'pilot' }).expect(201);
    await as('post', `/workspaces/${id}/resume`).expect(200);
  });

  it('stays paused when the mail that was kept cannot be read, so that it can be tried again', async () => {
    await as('post', `/workspaces/${id}/suspend`, { name: 'Harbor Marine' }).expect(200);
    const broken = vi.spyOn(s.get(RecoveryService), 'recover').mockRejectedValueOnce(new Error('The storage is away'));
    const res = await as('post', `/workspaces/${id}/resume`).expect(503);
    expect(res.body.error.message).toMatch(/still paused/);
    expect(await row(id)).toMatchObject({ suspended: true });
    await as('post', `/workspaces/${id}/resume`).expect(200);
    expect(broken).toHaveBeenCalledTimes(2);
    expect(await row(id)).toMatchObject({ suspended: false });
    broken.mockRestore();
  });

  it('is refused for a time zone that does not exist', async () => {
    const body = { name: 'Zone', adminName: 'Z', adminEmail: 'z@zone.test', buyerAddress: 'q@zone.test', plan: 'pilot' };
    const res = await as('post', '/workspaces', { ...body, timezone: 'Chicago' }).expect(400);
    expect(res.body.error.message).toMatch(/America\/Chicago/);
    await as('post', '/workspaces', { ...body, timezone: 'America/Chicago' }).expect(201);
  });

  it('moves to a paid plan', async () => {
    await as('patch', `/workspaces/${id}/plan`, { plan: 'starter', monthlyPrice: 1100, included: 1000, endsAt: day(30), cancelled: false, billingCustomer: 'cus_harbor', readingFactor: 2 }).expect(200);
    const detail = (await as('get', `/workspaces/${id}`).expect(200)).body;
    expect(detail).toMatchObject({ plan: 'starter', monthlyPrice: 1100, included: 1000, state: 'running', billingCustomer: 'cus_harbor', readingFactor: 2 });
    expect(detail.people).toEqual([expect.objectContaining({ name: 'Dana Ruiz', role: 'admin', status: 'invited' })]);
    expect(detail.setup.find((x: any) => x.id === 'company').done).toBe(false);
    // Only the three steps that are needed count; the address and the rest can come later.
    expect(await row(id)).toMatchObject({ setupDone: 0, setupTotal: 3 });
    expect(await s.get(PlatformService).resolveBilling('cus_harbor')).toBe(id);
    // One payment customer cannot pay for two workspaces.
    await as('patch', `/workspaces/${TENANT}/plan`, { plan: 'lite', monthlyPrice: 600, included: 300, endsAt: null, cancelled: false, billingCustomer: 'cus_harbor', readingFactor: 1 }).expect(409);
    expect((await row(TENANT)).plan).toBe('pilot');
    const { totals } = (await as('get', '/overview').expect(200)).body;
    expect(totals).toMatchObject({ monthly: 1100, paying: 1 });
  });

  it('is shown when something needs doing', async () => {
    await as('patch', `/workspaces/${id}/plan`, { plan: 'starter', monthlyPrice: 1100, included: 1000, endsAt: day(-3), cancelled: false, billingCustomer: 'cus_harbor', readingFactor: 1 }).expect(200);
    const { attention } = (await as('get', '/overview').expect(200)).body;
    expect(attention.find((a: any) => a.workspaceId === id && a.kind === 'overdue')).toBeTruthy();
    // A failed payment stays one when somebody only corrects the price.
    const end = new Date(`${day(20)}T14:12:09Z`);
    await s.get(PlanService).change(id, () => ({ status: 'grace', current_period_end: end, grace_until: new Date(Date.now() + 86_400_000) }));
    await as('patch', `/workspaces/${id}/plan`, { plan: 'starter', monthlyPrice: 1000, included: 1000, endsAt: day(20), cancelled: false, billingCustomer: 'cus_harbor', readingFactor: 1 }).expect(200);
    expect(await row(id)).toMatchObject({ state: 'overdue', monthlyPrice: 1000, endsAt: end.toISOString() });
    await as('post', `/workspaces/${id}/paid`, { until: day(27) }).expect(200);
    expect((await row(id)).state).toBe('running');
  });

  it('can be locked out and let back in, and its open sign-ins end', async () => {
    await as('post', `/workspaces/${TENANT}/suspend`, { name: 'Something else' }).expect(400);
    await s.api('get', '/v1/auth/me').expect(200);
    await as('post', `/workspaces/${TENANT}/suspend`, { name: 'Acme Fasteners' }).expect(200);
    await s.api('get', '/v1/auth/me').expect(401);
    await http().post('/v1/auth/login').send({ email: 'admin@acme.test', password: PASSWORD }).expect(401);
    expect(await row(TENANT)).toMatchObject({ suspended: true });
    await as('post', `/workspaces/${TENANT}/resume`).expect(200);
    await s.api('get', '/v1/auth/me').expect(401);
    await http().post('/v1/auth/login').send({ email: 'admin@acme.test', password: PASSWORD }).expect(200);
  });

  it('gets a new sign-in link by email, and the operator does not get to see it', async () => {
    const person = (await as('get', `/workspaces/${TENANT}`).expect(200)).body.people[0];
    const res = await as('post', `/workspaces/${TENANT}/sign-in-link`, { userId: person.id }).expect(200);
    expect(res.body).toEqual({ emailed: true });
    expect(await smtp.mailTo('admin@acme.test')).toMatch(/set-password#/);
    // The customer sees in their own log that it was us.
    const admin = await http().post('/v1/auth/login').send({ email: 'admin@acme.test', password: PASSWORD }).expect(200);
    const log = (await http().get('/v1/audit?action=user.password_link').set('Cookie', admin.headers['set-cookie'] as unknown as string[]).expect(200)).body.items;
    expect(log[0]).toMatchObject({ who: 'Counterdesk support', about: person.name });
    // When the mail does not go out, the link is not shown instead: it would let the operator in.
    const broken = vi.spyOn(s.get(SystemMailService), 'send').mockResolvedValue(false);
    const failed = await as('post', `/workspaces/${TENANT}/sign-in-link`, { userId: person.id }).expect(502);
    expect(JSON.stringify(failed.body)).not.toMatch(/set-password/);
    const made = await as('post', '/workspaces', { name: 'Reef Supply', adminName: 'Lee', adminEmail: 'lee@reef.test', buyerAddress: 'q@reef.test', plan: 'pilot' }).expect(201);
    expect(made.body.emailed).toBe(false);
    expect(JSON.stringify(made.body)).not.toMatch(/set-password/);
    broken.mockRestore();
    // Another workspace's person cannot be reached through this one.
    await as('post', `/workspaces/${id}/sign-in-link`, { userId: person.id }).expect(404);
  });

  it('shows nothing of what the customer quotes', async () => {
    await s.get(PlatformService);
    const seen = JSON.stringify([(await as('get', `/workspaces/${TENANT}`).expect(200)).body, (await as('get', '/overview').expect(200)).body]);
    expect(seen).not.toMatch(/subject|body_text|total"|sender/);
  });

  it('is deleted after a wait, and can be kept until then', async () => {
    await as('post', `/workspaces/${id}/deletion`, { name: 'Harbor Marine' }).expect(200);
    expect((await row(id)).deleteAfter.slice(0, 10)).toBe(day(30));
    await as('delete', `/workspaces/${id}/deletion`).expect(200);
    expect((await row(id)).deleteAfter).toBeNull();
  });
});

describe('past quotes for learning', () => {
  it('shows who asked for the setup, and raises what they may load', async () => {
    // Pausing the workspace further up ended every session, so the admin signs in again.
    const admin = await http().post('/v1/auth/login').send({ email: 'admin@acme.test', password: PASSWORD }).expect(200);
    const asAdmin = (method: 'get' | 'post', path: string) =>
      http()[method](path).set('Cookie', admin.headers['set-cookie'] as unknown as string[]).set('X-CSRF-Token', admin.body.csrfToken);
    await asAdmin('post', '/v1/learning/setup').expect(200);
    const asked = async () => (await as('get', '/overview').expect(200)).body.attention.filter((a: any) => a.workspaceId === TENANT && a.kind === 'wants_setup');
    expect(await asked()).toHaveLength(1);
    await as('patch', `/workspaces/${TENANT}/past-quotes`, { lines: 30_001 }).expect(400);
    await as('patch', `/workspaces/${TENANT}/past-quotes`, { lines: 30_000 }).expect(200);
    expect(await asked()).toHaveLength(0);
    expect(await row(TENANT)).toMatchObject({ pastLines: 30_000, pastSetupAskedAt: null });
    expect((await asAdmin('get', '/v1/learning').expect(200)).body.past.allowed).toBe(30_000);
  });
});

describe('what operators did', () => {
  it('is written down, and the database does not let the app change it', async () => {
    const { items } = (await as('get', '/log').expect(200)).body;
    const actions = items.map((i: any) => i.action);
    for (const a of ['login', 'workspace.created', 'plan.changed', 'plan.paid', 'workspace.suspended', 'workspace.resumed', 'sign_in_link', 'deletion.requested', 'deletion.cancelled']) expect(actions).toContain(a);
    expect(items[0]).toMatchObject({ by: 'Owner' });
    const db = s.get(PlatformService).getPgPool();
    await expect(db.query('DELETE FROM platform.operator_events')).rejects.toThrow(/permission denied/);
    await expect(db.query('SELECT password_hash FROM platform.operators')).rejects.toThrow(/permission denied/);
  });

  it('shows how the system is doing', async () => {
    const sys = (await as('get', '/system').expect(200)).body;
    expect(sys).toMatchObject({ database: true, redis: true, reader: true, mail: true, ai: { provider: 'mock' } });
    expect(sys.queues.find((q: any) => q.name === 'understand')).toMatchObject({ waiting: 0 });
  });

  it('counts the requests that wait, and still answers while Redis is away', async () => {
    const queue = s.get<Queue>(getQueueToken('understand'));
    const waiting = async () => (await as('get', '/system').expect(200)).body.queues.find((q: any) => q.name === 'understand').waiting;
    await queue.pause();
    try {
      for (const n of [1, 2]) await s.deliver({ from: 'Pat <pat@buyerco.test>', subject: `Waits ${n}`, body: '5 ea hex nut' });
      for (let i = 0; i < 50 && (await waiting()) < 2; i++) await new Promise((r) => setTimeout(r, 100));
      expect(await waiting()).toBe(2);
    } finally {
      await queue.resume();
    }
    const sys = (await s.withoutRedis(() => as('get', '/system').expect(200))).body;
    expect(sys).toMatchObject({ database: true, redis: false, queues: [] });
  }, 60_000);

  it('ends with signing out, and a blocked operator is out at once', async () => {
    await as('post', '/logout').expect(200);
    await as('get', '/me').expect(401);
    const again = await login({ email: EMAIL, password: op.password, code: code(1) }).expect(200);
    signedIn = { cookie: again.headers['set-cookie'] as unknown as string[], csrf: again.body.csrfToken };
    await as('get', '/me').expect(200);
    await s.get(PlatformService).blockOperator(EMAIL);
    await as('get', '/me').expect(401);
    await login({ email: EMAIL, password: op.password, code: code(-1) }).expect(401);
  });
});
