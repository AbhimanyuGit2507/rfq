import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlertsService } from '../src/modules/notifications/alerts.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type FakeSmtp, fakeSmtp } from './fake-smtp.js';
import { type Stack, startStack, TENANT, PASSWORD } from './harness.js';

let s: Stack;
let smtp: FakeSmtp;
const PASS = 'A-long-enough-1';
const http = () => request(s.app.getHttpServer());
const linkIn = (mail: string) => mail.match(/set-password#([0-9a-f]{64})/)![1]!;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);

interface Signed {
  id: string;
  cookie: string[];
  api(method: 'get' | 'post' | 'patch' | 'delete', url: string, body?: object): request.Test;
}
const signed = (res: request.Response, id: string): Signed => {
  const cookie = res.headers['set-cookie'] as unknown as string[];
  return {
    id,
    cookie,
    api: (method, url, body) => {
      const r = http()[method](url).set('Cookie', cookie).set('X-CSRF-Token', res.body.csrfToken);
      return body ? r.send(body) : r;
    },
  };
};
const people = async () => (await s.api('get', '/v1/users').expect(200)).body.items as Array<Record<string, any>>;
const person = async (email: string) => (await people()).find((p) => p.email === email)!;

/** Invited, joined and signed in, the way a new colleague is. */
async function join(email: string, role = 'rep', name = email.split('@')[0]!): Promise<Signed> {
  await s.api('post', '/v1/users/invite', { role, people: [{ email, name }] }).expect(201);
  const token = linkIn(await smtp.mailTo(email));
  const res = await http().post('/v1/auth/password-link/use').send({ token, password: PASS }).expect(200);
  return signed(res, (await person(email)).id);
}

const alertsOf = async (who: Signed) => (await who.api('get', '/v1/notifications').expect(200)).body.items as Array<{ kind: string; readAt: string | null; payload: any }>;
let n = 0;
const ask = (from: string, qty = 100) =>
  s.quoteFor({ from, subject: `RFQ ${++n}`, body: `Please quote:\n${qty + n} ea 1/2-13 x 2 hex bolt 304 stainless` });

beforeAll(async () => {
  smtp = await fakeSmtp();
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`, MAIL_FROM: 'Counterdesk <hello@counterdesk.test>' });
  await s.importCatalog(['erp_item_id,sku,name,stock_uom,list_price,standard_cost', 'I1,HB-050-13-200-304,HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL,EA,1.25,0.55'].join('\n'));
  await s.api('patch', '/v1/settings', { repViewAll: false }).expect(200);
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

describe('inviting', () => {
  it('takes several people at once and says which address did not work', async () => {
    const res = await s.api('post', '/v1/users/invite', { role: 'rep', people: [{ email: 'Dana.Ruiz@acme.test' }, { email: 'admin@acme.test' }, { email: 'kim@acme.test', name: 'Kim Park' }] }).expect(201);
    expect(res.body.items.map((i: any) => [i.email, i.name, i.ok])).toEqual([
      ['dana.ruiz@acme.test', 'Dana Ruiz', true],
      ['admin@acme.test', undefined, false],
      ['kim@acme.test', 'Kim Park', true],
    ]);
    expect(res.body.items[1].error).toMatch(/already/);
    const mail = await smtp.mailTo('dana.ruiz@acme.test');
    expect(mail).toMatch(/Admin has invited you/);
    expect(mail).toMatch(/Acme Fasteners/);
    expect((await person('kim@acme.test')).status).toBe('invited');
    expect(new Date((await person('kim@acme.test')).invite_expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('is joined in one step: the page knows who asked, takes a corrected name and signs in', async () => {
    const token = linkIn(await smtp.mailTo('kim@acme.test'));
    const seen = await http().post('/v1/auth/password-link/check').send({ token }).expect(200);
    expect(seen.body).toMatchObject({ email: 'kim@acme.test', workspace: 'Acme Fasteners', name: 'Kim Park', role: 'rep', invited: true, invitedBy: 'Admin' });
    const res = await http().post('/v1/auth/password-link/use').send({ token, password: PASS, name: 'Kimberly Park' }).expect(200);
    expect(res.body.signedIn).toBe(true);
    const kim = signed(res, '');
    expect((await kim.api('get', '/v1/auth/me').expect(200)).body.user).toMatchObject({ name: 'Kimberly Park', role: 'rep' });
    expect(await person('kim@acme.test')).toMatchObject({ status: 'active', invite_expires_at: null });

    // A forgotten password is a different matter: whoever has that link still goes through the sign-in page.
    await http().post('/v1/auth/password-link/request').send({ email: 'kim@acme.test' }).expect(200);
    const again = linkIn(await smtp.mailTo('kim@acme.test'));
    const reset = await http().post('/v1/auth/password-link/use').send({ token: again, password: PASS, name: 'Someone Else' }).expect(200);
    expect(reset.body.signedIn).toBe(false);
    expect(reset.headers['set-cookie']).toBeUndefined();
    expect((await person('kim@acme.test')).name).toBe('Kimberly Park');
  });

  it('can be sent again and taken back, after which the address is free', async () => {
    const dana = await person('dana.ruiz@acme.test');
    const res = await s.api('post', `/v1/users/${dana.id}/invite`).expect(201);
    expect(res.body.emailed).toBe(true);
    const token = linkIn(await smtp.mailTo('dana.ruiz@acme.test'));
    await s.api('delete', `/v1/users/${dana.id}`).expect(200);
    await http().post('/v1/auth/password-link/check').send({ token }).expect(410);
    expect(await person('dana.ruiz@acme.test')).toBeUndefined();
    await s.api('post', '/v1/users/invite', { role: 'manager', people: [{ email: 'dana.ruiz@acme.test' }] }).expect(201);
    expect((await person('dana.ruiz@acme.test')).role).toBe('manager');
    await s.api('delete', `/v1/users/${(await person('dana.ruiz@acme.test')).id}`).expect(200);
    // Someone who has worked here has a history, and is blocked instead.
    await s.api('delete', `/v1/users/${(await person('kim@acme.test')).id}`).expect(409);
    await s.api('post', `/v1/users/${(await person('kim@acme.test')).id}/invite`).expect(409);
  });

  it('is an admin’s business only', async () => {
    const mo = await join('mo@acme.test', 'manager');
    const body = { role: 'admin', people: [{ email: 'friend@acme.test' }] };
    await mo.api('post', '/v1/users/invite', body).expect(403);
    await mo.api('get', '/v1/users').expect(403);
    await mo.api('patch', `/v1/users/${mo.id}`, { role: 'admin' }).expect(403);
    await mo.api('post', `/v1/users/${mo.id}/hand-over`, { to: null }).expect(403);
  });
});

describe('roles', () => {
  it('change at once, and a workspace never loses its last admin', async () => {
    const pat = await join('pat@acme.test', 'readonly');
    await pat.api('post', '/v1/rfqs/assign', { ids: [], ownerUserId: null }).expect(403);
    await s.api('patch', `/v1/users/${pat.id}`, { role: 'admin', name: 'Pat Low' }).expect(200);
    await pat.api('get', '/v1/users').expect(200);
    // Each may remove the other, but not both at the same moment.
    const me = (await s.api('get', '/v1/auth/me').expect(200)).body.user.id;
    const both = await Promise.all([pat.api('patch', `/v1/users/${me}`, { role: 'rep' }), s.api('patch', `/v1/users/${pat.id}`, { role: 'rep' })]);
    const admins = await inTenant((tx) => tx.user.findMany({ where: { role: 'admin', status: 'active' } }));
    expect(admins).toHaveLength(1);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    if (admins[0]!.id === pat.id) await pat.api('patch', `/v1/users/${me}`, { role: 'admin' }).expect(200);
    await s.api('patch', `/v1/users/${pat.id}`, { role: 'readonly' }).expect(200);
  });
});

describe('a customer with a rep', () => {
  let ann: Signed;
  let bob: Signed;
  let customer: string;

  it('has new requests go to that rep, who is told', async () => {
    [ann, bob] = [await join('ann@acme.test'), await join('bob@acme.test')];
    customer = await s.addCustomer({ erpId: 'C-1', name: 'Harbor Crane', domain: 'harbor.test' });
    await ann.api('patch', `/v1/customers/${customer}`, { ownerUserId: ann.id }).expect(403);
    await s.api('patch', `/v1/customers/${customer}`, { ownerUserId: ann.id }).expect(200);
    const listed = (await s.api('get', '/v1/customers').expect(200)).body.items.find((c: any) => c.id === customer);
    expect(listed.owner_name).toBe('ann');
    const { rfq } = await ask('lee@harbor.test');
    expect(rfq.rfq.owner_user_id).toBe(ann.id);
    expect((await alertsOf(ann)).some((a) => a.kind === 'rfq.new' && a.payload.rfqId === rfq.rfq.id)).toBe(true);
    await bob.api('get', `/v1/rfqs/${rfq.rfq.id}`).expect(404);
  });

  it('takes the rep from a customer list, and says which names it does not know', async () => {
    const csv = 'Customer No,Customer Name,Sales Rep\nC-7,Quay Works,Bob\nC-8,Dock Two,ann@acme.test\nC-9,Slip Three,Zelda';
    const file = { kind: 'customers', name: 'c.csv', content: Buffer.from(csv).toString('base64') };
    const seen = (await s.api('post', '/v1/lists', { ...file, save: false }).expect(201)).body;
    expect(seen.notes[0]).toMatch(/Zelda/);
    expect(seen.ready).toBe(3);
    await s.api('post', '/v1/lists', { ...file, save: true }).expect(201);
    const rows = await inTenant((tx) => tx.customer.findMany({ where: { erp_customer_id: { in: ['C-7', 'C-8', 'C-9'] } }, orderBy: { erp_customer_id: 'asc' } }));
    expect(rows.map((r) => r.owner_user_id)).toEqual([bob.id, ann.id, null]);
    await inTenant((tx) => tx.customer.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } }));
  });

  it('tells a person about work a colleague gives them, not about what they take themselves', async () => {
    const { rfq } = await ask('new@nowhere.test');
    expect(rfq.rfq.owner_user_id).toBeNull();
    await bob.api('post', '/v1/rfqs/assign', { ids: [rfq.rfq.id], ownerUserId: bob.id }).expect(201);
    expect((await alertsOf(bob)).filter((a) => a.kind === 'rfq.assigned')).toHaveLength(0);
    await bob.api('post', '/v1/rfqs/assign', { ids: [rfq.rfq.id], ownerUserId: ann.id }).expect(201);
    expect((await alertsOf(ann)).find((a) => a.kind === 'rfq.assigned')?.payload).toMatchObject({ rfqId: rfq.rfq.id, by: 'bob', count: 1 });
    await s.api('post', '/v1/rfqs/assign', { ids: [rfq.rfq.id], ownerUserId: bob.id }).expect(201);
  });

  it('keeps going when the rep leaves: open work and customers move, and the session ends', async () => {
    expect(await person('ann@acme.test')).toMatchObject({ customers: 1, open_requests: 1 });
    await s.api('patch', `/v1/users/${ann.id}`, { status: 'disabled', handOverTo: bob.id }).expect(200);
    await ann.api('get', '/v1/auth/me').expect(401);
    expect(await person('ann@acme.test')).toMatchObject({ status: 'disabled', customers: 0, open_requests: 0 });
    expect(await person('bob@acme.test')).toMatchObject({ customers: 1, open_requests: 2 });
    expect((await alertsOf(bob)).find((a) => a.kind === 'work.handed_over')?.payload).toMatchObject({ from: 'ann', requests: 1, customers: 1 });
    // Let back in, the old session stays dead.
    await s.api('patch', `/v1/users/${ann.id}`, { status: 'active' }).expect(200);
    await ann.api('get', '/v1/auth/me').expect(401);
    await http().post('/v1/auth/login').send({ email: 'ann@acme.test', password: PASS }).expect(200);
  });

  it('lends the work out for a holiday without blocking anyone', async () => {
    const res = await s.api('post', `/v1/users/${bob.id}/hand-over`, { to: null }).expect(201);
    expect(res.body).toEqual({ requests: 2, customers: 1, exceptions: 0 });
    expect(await person('bob@acme.test')).toMatchObject({ status: 'active', customers: 0, open_requests: 0 });
    await s.api('post', `/v1/users/${bob.id}/hand-over`, { to: bob.id }).expect(400);
  });

  it('does not wake someone who was invited and blocked before joining', async () => {
    await s.api('post', '/v1/users/invite', { role: 'rep', people: [{ email: 'never@acme.test' }] }).expect(201);
    const p = await person('never@acme.test');
    await s.api('patch', `/v1/users/${p.id}`, { status: 'disabled' }).expect(200);
    await s.api('patch', `/v1/users/${p.id}`, { status: 'active' }).expect(200);
    expect((await person('never@acme.test')).status).toBe('invited');
  });
});

describe('approval', () => {
  it('is asked for above the total an admin sets, and both sides are told', async () => {
    const [rep, boss] = [await join('rep1@acme.test'), await join('boss@acme.test', 'manager')];
    await s.addCustomer({ erpId: 'C-2', name: 'Pier Nine', domain: 'pier.test' });
    await s.api('patch', '/v1/thresholds', { items: [{ key: 'approval.total', value: 'lots' }] }).expect(400);
    await s.api('patch', '/v1/thresholds', { items: [{ key: 'approval.total', value: '1000' }] }).expect(200);

    const small = await ask('buy@pier.test', 100);
    expect((await rep.api('post', `/v1/quotes/${small.quote.id}/submit`, { rowVersion: small.version.row_version }).expect(201)).body.version.status).toBe('approved');

    const big = await ask('buy@pier.test', 1000);
    const url = `/v1/quotes/${big.quote.id}`;
    const asked = (await rep.api('post', `${url}/submit`, { rowVersion: big.version.row_version }).expect(201)).body.version;
    expect(asked.status).toBe('awaiting_approval');
    const wanted = (await alertsOf(boss)).find((a) => a.kind === 'approval.needed')!;
    expect(wanted.payload).toMatchObject({ quotationId: big.quote.id, quoteNumber: big.quote.quote_number, by: 'rep1' });
    expect((await alertsOf(rep)).some((a) => a.kind === 'approval.needed')).toBe(false);

    await boss.api('post', `${url}/reject`, { version: asked.version, rowVersion: asked.row_version, note: 'Ask for freight first' }).expect(201);
    expect((await alertsOf(rep)).find((a) => a.kind === 'quote.sent_back')?.payload).toMatchObject({ by: 'boss', note: 'Ask for freight first', rfqId: big.rfq.rfq.id });
    // Decided, so it no longer waits for anyone.
    expect((await alertsOf(boss)).filter((a) => a.kind === 'approval.needed' && !a.readAt)).toHaveLength(0);

    const next = (await rep.api('get', url).expect(200)).body.version;
    const again = (await rep.api('post', `${url}/submit`, { rowVersion: next.row_version }).expect(201)).body.version;
    await boss.api('post', `${url}/approve`, { version: again.version, rowVersion: again.row_version }).expect(201);
    expect((await alertsOf(rep)).some((a) => a.kind === 'quote.approved')).toBe(true);
  });
});

describe('alerts by email', () => {
  it('go once, for what was not seen in the app, and not to someone who turned them off', async () => {
    const [sam, lou] = [await join('sam@acme.test'), await join('lou@acme.test')];
    await lou.api('patch', '/v1/auth/me', { emailAlerts: false }).expect(200);
    await inTenant((tx) => tx.notification.updateMany({ data: { read_at: new Date() } }));
    const [one, two] = [await ask('a@pier.test'), await ask('b@pier.test')];
    for (const who of [sam, lou]) await s.api('post', '/v1/rfqs/assign', { ids: [one.rfq.rfq.id, two.rfq.rfq.id], ownerUserId: who.id }).expect(201);
    smtp.mails.length = 0;
    const alerts = s.get(AlertsService);
    await alerts.runFor(TENANT);
    expect(smtp.mails).toHaveLength(0);
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    await Promise.all([alerts.runFor(TENANT, later(11)), alerts.runFor(TENANT, later(11))]);
    const mail = await smtp.mailTo('sam@acme.test');
    expect(mail).toMatch(/Admin assigned you 2 requests/);
    // One piece of news opens what it is about.
    expect(mail).toMatch(/\/inbox/);
    await alerts.runFor(TENANT, later(30));
    expect(smtp.mails.filter((m) => /To: (sam|lou)@/.test(m))).toHaveLength(0);

    // The next one waits until an hour after the last mail.
    await s.api('post', `/v1/rfqs/${one.rfq.rfq.id}/assign`, { ownerUserId: sam.id }).expect(201);
    await alerts.runFor(TENANT, later(40));
    expect(smtp.mails.filter((m) => m.includes('To: sam@'))).toHaveLength(0);
    await alerts.runFor(TENANT, later(75));
    expect(await smtp.mailTo('sam@acme.test')).toMatch(/Admin assigned you a request/);
  });
});

describe('two-factor authentication for everyone', () => {
  it('leave someone without them only the way to set them up', async () => {
    const rep = await join('codes@acme.test');
    await s.api('patch', '/v1/settings', { requireTwoStep: true }).expect(400);
    const addCodes = async (api: Signed['api'] | Stack['api'], password: string) => {
      const { secretBase32 } = (await api('post', '/v1/auth/mfa/setup').expect(201)).body;
      const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secretBase32) }).generate();
      await api('post', '/v1/auth/mfa/confirm', { secretBase32, code, password }).expect(201);
    };
    await addCodes(s.api, PASSWORD);
    await s.api('patch', '/v1/settings', { requireTwoStep: true }).expect(200);
    expect((await rep.api('get', '/v1/auth/me').expect(200)).body.user.mustAddTwoStep).toBe(true);
    const refused = await rep.api('get', '/v1/rfqs').expect(403);
    expect(refused.body.error.message).toMatch(/two-factor authentication/i);
    await addCodes(rep.api, PASS);
    await rep.api('get', '/v1/rfqs').expect(200);
    expect(await person('codes@acme.test')).toMatchObject({ two_step: true });
    await s.api('patch', '/v1/settings', { requireTwoStep: false }).expect(200);
  });
});

describe('your own account', () => {
  it('changes its name and password, and other devices are signed out', async () => {
    const jo = await join('jo@acme.test');
    await jo.api('patch', '/v1/auth/me', { name: 'Jo March', role: 'admin' }).expect(200);
    expect(await person('jo@acme.test')).toMatchObject({ name: 'Jo March', role: 'rep' });
    const other = signed(await http().post('/v1/auth/login').send({ email: 'jo@acme.test', password: PASS }).expect(200), jo.id);
    await jo.api('post', '/v1/auth/password', { current: 'nope', next: 'Another-one-22' }).expect(403);
    const res = await jo.api('post', '/v1/auth/password', { current: PASS, next: 'Another-one-22' }).expect(201);
    await other.api('get', '/v1/auth/me').expect(401);
    await signed(res, jo.id).api('get', '/v1/auth/me').expect(200);
    await http().post('/v1/auth/login').send({ email: 'jo@acme.test', password: 'Another-one-22' }).expect(200);
  });
});

describe('setting up', () => {
  it('says the mail works only once a buyer’s mail has come in, and takes a pasted email as a request', async () => {
    const steps = async () => Object.fromEntries((await s.api('get', '/v1/settings/setup').expect(200)).body.steps.map((x: any) => [x.id, x.done]));
    expect((await steps()).email).toBe(true);
    await inTenant((tx) => tx.mailbox.updateMany({ data: { last_message_at: null } }));
    expect((await steps()).email).toBe(false);

    const id = crypto.randomUUID();
    await s.api('post', `/v1/rfqs/upload/${id}/complete`, { files: [] }).expect(400);
    await s.api('post', `/v1/rfqs/upload/${id}/complete`, { subject: 'An old one', bodyText: 'Please quote 75 ea 1/2-13 x 2 hex bolt 304 stainless', files: [] }).expect(201);
    const find = () => inTenant((tx) => tx.rfq.findFirst({ where: { message: { subject: 'An old one' } } }));
    for (let i = 0; i < 100 && (await find())?.stage !== 'notify.draft' && (await find())?.stage !== 'rules.check'; i++) await new Promise((r) => setTimeout(r, 200));
    // Whoever puts a request in works on it.
    expect((await find())?.owner_user_id).toBe((await s.api('get', '/v1/auth/me')).body.user.id);
  });

  it('shows who did what', async () => {
    const { items } = (await s.api('get', '/v1/audit').expect(200)).body;
    expect(items.find((i: any) => i.action === 'user.invite')?.who).toBe('Admin');
  });
});
