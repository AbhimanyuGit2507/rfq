import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { EventsGateway } from '../src/modules/events/events.gateway.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { PASSWORD, type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
let root: pg.Client;
const http = () => request(s.app.getHttpServer());
const login = (email: string, password = PASSWORD, from = '198.51.100.1') =>
  http().post('/v1/auth/login').set('X-Forwarded-For', from).send({ email, password });

async function person(name: string): Promise<{ id: string; email: string }> {
  const id = crypto.randomUUID();
  const email = `${name}@acme.test`;
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.user.create({ data: { id, tenant_id: TENANT, name, email, role: 'rep' } }));
  await s.get(PlatformService).createIdentity(id, TENANT, email, await s.get(AuthService).hashPassword(PASSWORD));
  return { id, email };
}

beforeAll(async () => {
  s = await startStack({ TRUST_PROXY_HOPS: '1', STRANGERS_HOURLY_LIMIT: '5' });
  const url = new URL(process.env.DATABASE_URL!);
  url.username = 'postgres';
  url.password = 'pg';
  root = new pg.Client({ connectionString: url.toString() });
  await root.connect();
});
afterAll(async () => {
  await root?.end();
  await s?.close();
});

it('starts counting wrong passwords again once a lock has run out', async () => {
  const { id, email } = await person('locked');
  for (let i = 0; i < 10; i++) await s.get(PlatformService).recordLoginFailure(email);
  await login(email).expect(401);
  await root.query(`UPDATE platform.login_identities SET locked_until = now() - interval '1 second' WHERE user_id = $1`, [id]);
  await login(email, 'not-the-password').expect(401);
  await login(email).expect(200);
});

it('asks for the password before two-factor authentication is turned on', async () => {
  const { email } = await person('phone');
  const signedIn = await login(email).expect(200);
  const secretBase32 = new OTPAuth.Secret({ size: 20 }).base32;
  const code = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secretBase32) }).generate();
  const confirm = (body: object) =>
    http()
      .post('/v1/auth/mfa/confirm')
      .set('Cookie', signedIn.headers['set-cookie'] as unknown as string[])
      .set('X-CSRF-Token', signedIn.body.csrfToken)
      .send({ secretBase32, code, ...body });
  await confirm({}).expect(403);
  await confirm({ password: 'not-the-password' }).expect(403);
  await confirm({ password: PASSWORD }).expect(201);
});

it('closes the live connection of someone who may no longer sign in', async () => {
  const { id, email } = await person('leaver');
  const cookie = ((await login(email).expect(200)).headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
  let open = true;
  const client = { handshake: { headers: { cookie } }, data: {}, join: async () => undefined, disconnect: () => (open = false) };
  const live = s.get(EventsGateway);
  await live.handleConnection(client as never);
  await live.checkConnections();
  expect(open).toBe(true);
  await root.query(`UPDATE platform.login_identities SET disabled_at = now() WHERE user_id = $1`, [id]);
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.user.update({ where: { id }, data: { status: 'disabled' } }));
  await live.checkConnections();
  expect(open).toBe(false);
});

it('gives a web page from a stranger as a download', async () => {
  const open = async (name: string, content: string) => {
    const { rfq } = await s.quoteFor({ from: 'buyer@stranger.test', subject: name, body: 'Please quote\n100 EA HB-304\n', attachments: [{ name, content }] });
    const { url } = (await s.api('get', `/v1/rfqs/${rfq.rfq.id}/source/${rfq.rfq.message.attachments[0].id}`).expect(200)).body;
    return (await fetch(url)).headers;
  };
  const page = await open('list.html', '<script>alert(1)</script>');
  expect(page.get('content-disposition')).toContain('attachment');
  expect(page.get('content-type')).toBe('application/octet-stream');
  const sheet = await open('list.csv', 'Item,Qty\nHex bolt 304,5\n');
  expect(sheet.get('content-disposition')).toContain('list.csv');
});

it('says when the mail server found that the sender is not who they say', async () => {
  const body = 'Please quote\n40 EA HB-304\n';
  const forged = await s.quoteFor({ from: 'buyer@stranger.test', subject: 'Forged', body, headers: ['Authentication-Results: spf=fail (sender IP is 192.0.2.7) smtp.mailfrom=stranger.test;\r\n dkim=none; dmarc=fail action=none header.from=stranger.test'] });
  expect(forged.rfq.rfq.message.sender_check).toBe('fail');
  const plain = await s.quoteFor({ from: 'buyer@stranger.test', subject: 'Plain', body: '55 EA HB-304' });
  expect(plain.rfq.rfq.message.sender_check).toBeNull();
});

it('makes only the address wait that guesses a password', async () => {
  const { email } = await person('guessed');
  for (let i = 0; i < 12; i++) await login(email, 'a-guess', '203.0.113.9').expect(401);
  await login(email, PASSWORD, '203.0.113.9').expect(401);
  await login(email, PASSWORD, '198.51.100.20').expect(200);
});

it('closes the sign-in to new addresses while many are guessing, not to the ones used before', async () => {
  const { id, email } = await person('targeted');
  await login(email, PASSWORD, '2001:db8:1:2::5').expect(200);
  for (let i = 0; i < 10; i++) await login(email, 'a-guess', `203.0.113.${100 + i}`).expect(401);
  await login(email, PASSWORD, '203.0.113.200').expect(401);
  // The same house, another device.
  const home = await login(email, PASSWORD, '2001:db8:1:2:aaaa::7').expect(200);

  // Someone who is signed in can still confirm with their password, and guessing there has an end too.
  const secretBase32 = new OTPAuth.Secret({ size: 20 }).base32;
  const confirm = (password: string) =>
    http()
      .post('/v1/auth/mfa/confirm')
      .set('Cookie', home.headers['set-cookie'] as unknown as string[])
      .set('X-CSRF-Token', home.body.csrfToken)
      .send({ secretBase32, code: new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secretBase32) }).generate(), password });
  for (let i = 0; i < 10; i++) await confirm('a-guess').expect(403);
  await confirm(PASSWORD).expect(403);
  expect((await s.get(TenancyService).withTenant(TENANT, (tx) => tx.user.findUnique({ where: { id } })))?.status).toBe('active');
});

it('reads only so much mail an hour from people nobody knows, and all of it from customers', async () => {
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.message.updateMany({ data: { created_at: new Date(Date.now() - 2 * 3_600_000) } }));
  const send = (from: string, i: number) => s.sendMail({ from, subject: `Mail ${i} of ${from}`, body: `Please quote\n${i} EA HB-304\n` });
  for (let i = 1; i <= 7; i++) await send(`robot${i}@bulk${i}.test`, i);
  for (let i = 1; i <= 2; i++) await send('pat@buyerco.test', i);
  const held = await s.get(TenancyService).withTenant(TENANT, (tx) =>
    tx.rfq.findMany({ where: { failure_code: 'sender.limit' }, include: { message: true }, orderBy: { received_at: 'asc' } }),
  );
  expect(held.map((r) => r.message.sender_address).sort()).toEqual(['robot6@bulk6.test', 'robot7@bulk7.test']);
  expect((await s.api('get', `/v1/rfqs/${held[0]!.id}`).expect(200)).body.failureReason).toMatch(/5 emails came within an hour/);
});

it('does not read without end what only claims to come from a colleague', async () => {
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.message.updateMany({ data: { created_at: new Date(Date.now() - 2 * 3_600_000) } }));
  const { email } = await person('copied');
  const failed = ['Authentication-Results: mx.test; dmarc=fail action=none header.from=acme.test'];
  for (let i = 1; i <= 7; i++) await s.sendMail({ from: email, subject: `Forged ${i}`, body: `Please quote\n${i} EA HB-304\n`, headers: failed });
  for (let i = 1; i <= 2; i++) await s.sendMail({ from: email, subject: `Mine ${i}`, body: `Please quote\n${i} EA HB-304\n` });
  const mails = await s.get(TenancyService).withTenant(TENANT, (tx) => tx.rfq.findMany({ where: { failure_code: 'sender.limit', message: { sender_address: email } }, include: { message: true } }));
  expect(mails.map((r) => r.message.subject).sort()).toEqual(['Forged 6', 'Forged 7']);
});
