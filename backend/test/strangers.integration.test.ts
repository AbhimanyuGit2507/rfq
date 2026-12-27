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
const login = (email: string, password = PASSWORD) => http().post('/v1/auth/login').send({ email, password });

async function person(name: string): Promise<{ id: string; email: string }> {
  const id = crypto.randomUUID();
  const email = `${name}@acme.test`;
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.user.create({ data: { id, tenant_id: TENANT, name, email, role: 'rep' } }));
  await s.get(PlatformService).createIdentity(id, TENANT, email, await s.get(AuthService).hashPassword(PASSWORD));
  return { id, email };
}

beforeAll(async () => {
  s = await startStack();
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
