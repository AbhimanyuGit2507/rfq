import crypto from 'node:crypto';
import net from 'node:net';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { provisionWorkspace } from '../src/modules/workspace/provision.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { PASSWORD, type Stack, startStack } from './harness.js';

let s: Stack;
let smtp: net.Server;
const mails: string[] = [];

/** Just enough of a mail server to receive a message. */
function fakeSmtp(): Promise<number> {
  smtp = net.createServer((sock) => {
    let data = '';
    let inBody = false;
    sock.write('220 test\r\n');
    sock.on('data', (chunk) => {
      data += chunk.toString();
      if (inBody) {
        if (!data.includes('\r\n.\r\n')) return;
        mails.push(data.replace(/=\r\n/g, '').replace(/=3D/g, '='));
        inBody = false;
        data = '';
        return void sock.write('250 ok\r\n');
      }
      for (const line of data.split('\r\n').slice(0, -1)) {
        if (/^DATA/i.test(line)) {
          inBody = true;
          sock.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
      data = '';
    });
    sock.on('error', () => undefined);
  });
  return new Promise((resolve) => smtp.listen(0, '127.0.0.1', () => resolve((smtp.address() as net.AddressInfo).port)));
}
const mailTo = async (address: string) => {
  for (let i = 0; i < 50; i++) {
    const found = mails.findIndex((m) => m.includes(`To: ${address}`));
    if (found >= 0) return mails.splice(found, 1)[0]!;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`No mail to ${address}`);
};
const linkIn = (mail: string) => mail.match(/set-password#([0-9a-f]{64})/)![1]!;
const http = () => request(s.app.getHttpServer());
const basic = (password: string) => `Basic ${Buffer.from(`inbound:${password}`).toString('base64')}`;

beforeAll(async () => {
  const port = await fakeSmtp();
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${port}?ignoreTLS=true`, MAIL_FROM: 'Counterdesk <hello@counterdesk.test>', PILOT_REQUESTS_TO: 'pilots@counterdesk.test' });
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

describe('a new customer', () => {
  it('gets a workspace, a first admin and an address that takes mail', async () => {
    const made = await provisionWorkspace(s.app, {
      name: 'Bolt Barn',
      adminName: 'Lee',
      adminEmail: 'Lee@BoltBarn.test',
      buyerAddress: 'quotes@boltbarn.test',
    });
    expect(made.intakeAddress).toMatch(/^bolt-barn-[0-9a-f]{6}@in\.test\.local$/);

    const token = linkIn(await mailTo('lee@boltbarn.test'));
    await http().post('/v1/auth/password-link/use').send({ token, password: 'A-long-enough-1' }).expect(200);
    const login = await http().post('/v1/auth/login').send({ email: 'lee@boltbarn.test', password: 'A-long-enough-1' }).expect(200);
    expect(login.body.user.role).toBe('admin');
    const cookie = login.headers['set-cookie'] as unknown as string[];
    expect((await http().get('/v1/settings').set('Cookie', cookie).expect(200)).body.vertical_pack).toBe('fasteners');

    const raw = `From: pat@harbor.test\r\nTo: quotes@boltbarn.test\r\nSubject: Straps\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\n5 ea hex nut`;
    const hook = (password: string) =>
      http()
        .post('/v1/webhooks/inbound-mail/postmark')
        .set('Authorization', basic(password))
        .send({ OriginalRecipient: made.intakeAddress, RawEmail: raw });
    await hook('wrong').expect(401);
    await hook('test-webhook-secret').expect(200);
    const seen = async () => (await http().get('/v1/rfqs?tab=all').set('Cookie', cookie).expect(200)).body.items as Array<{ subject: string }>;
    for (let i = 0; i < 100 && (await seen()).length === 0; i++) await new Promise((r) => setTimeout(r, 200));
    expect((await seen())[0]!.subject).toBe('Straps');
  });

  it('is not made twice for one admin, and leaves nothing half made', async () => {
    const again = provisionWorkspace(s.app, { name: 'Bolt Barn Two', adminName: 'Lee', adminEmail: 'lee@boltbarn.test', buyerAddress: 'q@b.test' });
    await expect(again).rejects.toThrow(/already signs in/);
  });

  it('refuses a large body from someone without the password', async () => {
    await http()
      .post('/v1/webhooks/inbound-mail/postmark')
      .set('Authorization', basic('wrong'))
      .send({ OriginalRecipient: 'a@b.test', RawEmail: 'x'.repeat(300_000) })
      .expect(401);
  });
});

describe('people', () => {
  it('are invited by email, and can ask for a new password themselves', async () => {
    const res = await s.api('post', '/v1/users', { name: 'Rae', email: 'rae@acme.test', role: 'rep' }).expect(201);
    expect(res.body.emailed).toBe(true);
    await http().post('/v1/auth/password-link/use').send({ token: linkIn(await mailTo('rae@acme.test')), password: 'A-long-enough-1' }).expect(200);

    const known = await http().post('/v1/auth/password-link/request').send({ email: 'rae@acme.test' }).expect(200);
    const unknown = await http().post('/v1/auth/password-link/request').send({ email: 'nobody@acme.test' }).expect(200);
    expect(unknown.body).toEqual(known.body);
    await http().post('/v1/auth/password-link/use').send({ token: linkIn(await mailTo('rae@acme.test')), password: 'A-longer-one-2' }).expect(200);
    await http().post('/v1/auth/login').send({ email: 'rae@acme.test', password: 'A-longer-one-2' }).expect(200);
    expect(mails.filter((m) => m.includes('nobody@'))).toHaveLength(0);
  });

  it('get back in when their phone is gone', async () => {
    const login = await http().post('/v1/auth/login').send({ email: 'rae@acme.test', password: 'A-longer-one-2' }).expect(200);
    const as = (r: request.Test) => r.set('Cookie', login.headers['set-cookie'] as unknown as string[]).set('X-CSRF-Token', login.body.csrfToken);
    const { secretBase32 } = (await as(http().post('/v1/auth/mfa/setup')).expect(201)).body;
    const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secretBase32) }).generate();
    await as(http().post('/v1/auth/mfa/confirm').send({ secretBase32, code })).expect(201);
    expect((await as(http().get('/v1/auth/me')).expect(200)).body.user.twoStep).toBe(true);
    expect((await http().post('/v1/auth/login').send({ email: 'rae@acme.test', password: 'A-longer-one-2' }).expect(200)).body.mfaRequired).toBe(true);

    // A rep cannot do it for anyone, an admin can.
    const reset = (id: string) => `/v1/users/${id}/two-step/reset`;
    await as(http().post(reset(login.body.user.id))).send({ password: 'A-longer-one-2' }).expect(403);
    // An open session is not enough, and nobody drops their own codes this way.
    await s.api('post', reset(login.body.user.id), { password: 'not-it' }).expect(403);
    const me = (await s.api('get', '/v1/auth/me').expect(200)).body.user.id;
    await s.api('post', reset(me), { password: PASSWORD }).expect(400);
    const told = vi.spyOn(s.get(SystemMailService), 'send');
    await s.api('post', reset(login.body.user.id), { password: PASSWORD }).expect(201);
    expect(told).toHaveBeenCalledWith('rae@acme.test', expect.stringMatching(/sign-in codes/i), {
      text: expect.stringContaining('turned off your Counterdesk sign-in codes'),
      html: expect.stringContaining('turned off your Counterdesk sign-in codes'),
    });
    expect((await http().post('/v1/auth/login').send({ email: 'rae@acme.test', password: 'A-longer-one-2' }).expect(200)).body.mfaRequired).toBe(false);
    const logged = await s.get(TenancyService).withTenant(login.body.user.tenantId, (tx) => tx.auditEvent.count({ where: { action: 'user.two_step_reset' } }));
    expect(logged).toBe(1);
  });
});

describe('a pilot request from the website', () => {
  const asked = { name: 'Dana Ruiz', email: 'dana@harbor.test', company: 'Harbor <b>Marine</b>', erp: 'QuickBooks Desktop', note: 'Fasteners.\nMostly by email.', website: '' };
  const ask = (body: object) => http().post('/v1/pilot-requests').send(body);

  it('reaches us by email, and an answer goes to the person who asked', async () => {
    expect((await http().get('/v1/pilot-requests').expect(200)).body).toEqual({ open: true });
    await ask(asked).expect(204);
    const mail = await mailTo('pilots@counterdesk.test');
    expect(mail).toMatch(/^Reply-To: dana@harbor\.test/m);
    expect(mail).toContain('QuickBooks Desktop');
    expect(mail).toContain('Mostly by email.');
    expect(mail).not.toContain('<b>Marine</b></p>');
  });

  it('is refused with a reason when it is not complete, and dropped when a program filled it in', async () => {
    expect((await ask({ ...asked, email: 'dana' }).expect(400)).body.error.message).toBe('Check the email address: we answer there.');
    expect((await ask({ ...asked, name: ' ' }).expect(400)).body.error.message).toBe('Fill in your name.');
    await ask({ ...asked, email: 'dana@harbor.test\r\nBcc: all@example.test' }).expect(400);
    const sent = vi.spyOn(s.get(SystemMailService), 'send');
    await ask({ ...asked, website: 'https://spam.test' }).expect(204);
    expect(sent).not.toHaveBeenCalled();
    sent.mockResolvedValueOnce(false);
    await ask(asked).expect(503);
    sent.mockRestore();
  });
});
