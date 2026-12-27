import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SesEventsController } from '../src/modules/mail/ses-events.controller.js';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { saveOperator } from '../src/modules/operator/save-operator.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { UpdatesSender } from '../src/modules/updates/updates-sender.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** Amazon SES as the real client of Amazon calls it: every message arrives here as a signed request. */
interface SesCall {
  auth: string;
  to: string[];
  from: string;
  set?: string;
  raw: string;
}
let s: Stack;
let ses: http.Server;
const calls: SesCall[] = [];
/** What the next calls are answered with instead of success. */
let refusals: Array<{ status: number; type: string; to?: string }> = [];
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:counterdesk-mail';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

const web = () => request(s.app.getHttpServer());
const db = <T = any>(sql: string, args: unknown[] = []) => s.get(PlatformService).getPgPool().query(sql, args).then((r) => r.rows as T[]);
const mailTo = async (address: string) => {
  for (let i = 0; i < 60; i++) {
    const at = calls.findIndex((c) => c.to.includes(address));
    if (at >= 0) return calls.splice(at, 1)[0]!;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`No mail to ${address}`);
};
const statusOf = async (email: string) => (await db('SELECT status FROM platform.update_subscribers WHERE email_norm = $1', [email]))[0]?.status;
const confirmToken = (raw: string) => raw.match(/updates\/confirm#([0-9a-f]{64})/)![1]!;
const join = async (email: string) => {
  await web().post('/v1/updates').send({ email }).expect(204);
  await web().post('/v1/updates/confirm').send({ token: confirmToken((await mailTo(email)).raw) }).expect(200);
};
const fromAmazon = (body: object, over: Record<string, string> = {}) => {
  const m: Record<string, string> = { Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn: TOPIC, Message: JSON.stringify(body), Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a.pem', ...over };
  const signed = ['Message', 'MessageId', 'SubscribeURL', 'Subject', 'Timestamp', 'Token', 'TopicArn', 'Type'].filter((k) => m[k] !== undefined);
  m.Signature = crypto.sign('sha256', Buffer.from(signed.map((k) => `${k}\n${m[k]}\n`).join('')), privateKey).toString('base64');
  // As Amazon sends it: JSON that calls itself plain text.
  return web().post('/v1/webhooks/ses').set('Content-Type', 'text/plain; charset=UTF-8').send(JSON.stringify(m));
};
const bounce = (email: string, bounceType = 'Permanent') => fromAmazon({ eventType: 'Bounce', bounce: { bounceType, bouncedRecipients: [{ emailAddress: email }] } });

let op: { cookie: string[]; csrf: string };
const asOperator = (method: 'get' | 'post' | 'delete', url: string, body?: object) => {
  const r = web()[method](`/v1/operator/updates${url}`).set('Cookie', op.cookie).set('X-CSRF-Token', op.csrf);
  return body ? r.send(body) : r;
};
const finished = async (id: string) => {
  for (let i = 0; i < 150; i++) {
    const item = (await asOperator('get', '').expect(200)).body.items.find((x: any) => x.id === id);
    if (item.status !== 'sending') return item;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The update is still being sent');
};
const NEWS = { subject: 'Scans are read faster', body: 'Scanned requests are now ready in seconds.\n\nNothing changes for you.', linkLabel: 'Open Counterdesk', linkUrl: 'https://counterdesk.test/today' };

beforeAll(async () => {
  ses = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString()) as any;
      const to = body.Destination.ToAddresses as string[];
      const no = refusals.findIndex((r) => !r.to || to.includes(r.to));
      res.setHeader('content-type', 'application/json');
      if (no >= 0) {
        const r = refusals.splice(no, 1)[0]!;
        res.statusCode = r.status;
        res.setHeader('x-amzn-errortype', r.type);
        return void res.end(JSON.stringify({ message: 'refused' }));
      }
      calls.push({ auth: String(req.headers.authorization), to, from: body.FromEmailAddress, set: body.ConfigurationSetName, raw: Buffer.from(body.Content.Raw.Data, 'base64').toString().replace(/\r\n[ \t]+/g, ' ').replace(/=\r\n/g, '').replace(/=3D/g, '=') });
      res.end(JSON.stringify({ MessageId: crypto.randomUUID() }));
    });
  });
  await new Promise<void>((r) => ses.listen(0, '127.0.0.1', r));
  process.env.AWS_ENDPOINT_URL_SESV2 = `http://127.0.0.1:${(ses.address() as AddressInfo).port}`;
  s = await startStack({
    SES_REGION: 'us-east-1',
    SES_ACCESS_KEY_ID: 'AKIATEST',
    SES_SECRET_ACCESS_KEY: 'secret-for-tests',
    SES_CONFIGURATION_SET: 'counterdesk',
    SES_SNS_TOPIC_ARN: TOPIC,
    MAIL_FROM: 'Counterdesk <hello@counterdesk.test>',
    UPDATES_FROM: 'Counterdesk updates <news@counterdesk.test>',
    MAIL_PER_SECOND: '200',
    COMPANY_NAME: 'Example Company LLC',
    COMPANY_ADDRESS: '1 Example Street, Springfield',
  });
  vi.spyOn(s.get(SesEventsController), 'read').mockImplementation(async (url) => (url.endsWith('.pem') ? (publicKey.export({ type: 'spki', format: 'pem' }) as string) : ''));
  const made = await saveOperator(s.get(PlatformService), { email: 'owner@counterdesk.test', name: 'Owner' });
  const code = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(made.secret) }).generate();
  const login = await web().post('/v1/operator/login').send({ email: 'owner@counterdesk.test', password: made.password, code }).expect(200);
  op = { cookie: login.headers['set-cookie'] as unknown as string[], csrf: login.body.csrfToken };
});
afterAll(async () => {
  delete process.env.AWS_ENDPOINT_URL_SESV2;
  await s?.close();
  ses?.close();
});

describe('asking for updates', () => {
  it('takes effect only when the owner of the address confirms it', async () => {
    expect((await web().get('/v1/updates').expect(200)).body).toEqual({ open: true });
    await web().post('/v1/updates').send({ email: ' Pat@Harbor.test ' }).expect(204);
    const mail = await mailTo('pat@harbor.test');
    expect(mail.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d{8}\/us-east-1\/ses\//);
    expect(mail.set).toBe('counterdesk');
    expect(await statusOf('pat@harbor.test')).toBe('waiting');
    // Opening the link is not enough, because mail scanners open links.
    await web().post('/v1/updates/confirm').send({ token: 'f'.repeat(64) }).expect(410);
    const token = confirmToken(mail.raw);
    await web().post('/v1/updates/confirm').send({ token }).expect(200);
    expect(await statusOf('pat@harbor.test')).toBe('confirmed');
    // A second click is not an error.
    await web().post('/v1/updates/confirm').send({ token }).expect(200);
    const [row] = await db('SELECT wording, source, confirmed_at FROM platform.update_subscribers WHERE email_norm = $1', ['pat@harbor.test']);
    expect(row).toMatchObject({ source: 'website', wording: expect.stringMatching(/new features/), confirmed_at: expect.any(Date) });
  });

  it('answers the same for everyone and cannot be used to flood a stranger', async () => {
    await web().post('/v1/updates').send({ email: 'pat@harbor.test' }).expect(204);
    for (let i = 0; i < 4; i++) await web().post('/v1/updates').send({ email: 'stranger@harbor.test' }).expect(204);
    await mailTo('stranger@harbor.test');
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toEqual([]);
    await web().post('/v1/updates').send({ email: 'robot@harbor.test', website: 'http://spam.test' }).expect(204);
    expect(await statusOf('robot@harbor.test')).toBeUndefined();
    await web().post('/v1/updates').send({ email: 'no address' }).expect(400);
  });

  it('comes from the pilot form only when the box was ticked', async () => {
    const asked = { name: 'Kim', company: 'Kim Bolts', erp: 'Odoo', note: '' };
    await web().post('/v1/pilot-requests').send({ ...asked, email: 'kim@bolts.test' }).expect(204);
    expect(await statusOf('kim@bolts.test')).toBeUndefined();
    await web().post('/v1/pilot-requests').send({ ...asked, email: 'lou@bolts.test', updates: 'on' }).expect(204);
    await mailTo('lou@bolts.test');
    expect(await statusOf('lou@bolts.test')).toBe('waiting');
  });

  it('can be asked for again when the confirmation did not go out', async () => {
    refusals = [{ status: 400, type: 'SendingPausedException', to: 'again@bolts.test' }];
    await web().post('/v1/updates').send({ email: 'again@bolts.test' }).expect(204);
    for (let i = 0; i < 40 && refusals.length; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toEqual([]);
    await web().post('/v1/updates').send({ email: 'again@bolts.test' }).expect(204);
    await mailTo('again@bolts.test');
  });

  it('can be turned on and off by someone signed in', async () => {
    const mine = async () => (await s.api('get', '/v1/updates/mine').expect(200)).body;
    expect(await mine()).toEqual({ open: true, state: 'off' });
    await s.api('put', '/v1/updates/mine', { on: true }).expect(200);
    expect(await mine()).toEqual({ open: true, state: 'waiting' });
    await web().post('/v1/updates/confirm').send({ token: confirmToken((await mailTo('admin@acme.test')).raw) }).expect(200);
    expect(await mine()).toEqual({ open: true, state: 'on' });
    await s.api('put', '/v1/updates/mine', { on: false }).expect(200);
    expect(await mine()).toEqual({ open: true, state: 'off' });
  });
});

describe('sending an update', () => {
  it('goes once to everyone who confirmed, with the company address and a way out', async () => {
    await join('ana@valley.test');
    calls.length = 0;
    await asOperator('post', '/test', NEWS).expect(200);
    expect((await mailTo('owner@counterdesk.test')).raw).toContain('Scans are read faster');
    expect(calls).toEqual([]);

    const { id } = (await asOperator('post', '', NEWS).expect(201)).body;
    expect(await finished(id)).toMatchObject({ status: 'sent', sent: 2, failed: 0 });
    const mail = await mailTo('ana@valley.test');
    await mailTo('pat@harbor.test');
    expect(calls).toEqual([]);
    expect(mail.from).toContain('news@counterdesk.test');
    expect(mail.raw).toContain('1 Example Street, Springfield');
    expect(mail.raw).toMatch(/List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
    const [, path] = mail.raw.match(/List-Unsubscribe: <https?:\/\/[^/]+(\/v1\/updates\/leave\/[0-9a-f-]{36})>/)!;

    // Once more for the same update changes nothing.
    await s.get(UpdatesSender).run();
    expect(calls).toEqual([]);

    // A browser that opens the address is shown a page. Only the mail program’s POST, or the button there, ends it.
    expect((await web().get(path!).expect(302)).headers.location).toMatch(/\/updates\/leave#[0-9a-f-]{36}$/);
    expect(await statusOf('ana@valley.test')).toBe('confirmed');
    await web().post(path!).type('form').send('List-Unsubscribe=One-Click').expect(200);
    expect(await statusOf('ana@valley.test')).toBe('left');
    await web().post('/v1/updates/leave/00000000-0000-4000-8000-000000000000').expect(200);
  });

  it('leaves out who left, bounced or complained, and who never confirmed', async () => {
    await join('gone@valley.test');
    await join('angry@valley.test');
    await bounce('Gone@valley.test').expect(200);
    await fromAmazon({ notificationType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: 'angry@valley.test' }] } }).expect(200);
    expect(await statusOf('angry@valley.test')).toBe('left');
    calls.length = 0;
    const { id } = (await asOperator('post', '', { subject: 'Second', body: 'Text' }).expect(201)).body;
    expect(await finished(id)).toMatchObject({ status: 'sent', sent: 1 });
    expect(calls.map((c) => c.to[0])).toEqual(['pat@harbor.test']);
    // Whoever complained is not written to again, whoever types their address in.
    calls.length = 0;
    await web().post('/v1/updates').send({ email: 'angry@valley.test' }).expect(204);
    expect(calls).toEqual([]);
  });

  it('waits when Amazon is busy, skips an address it cannot use, and stops when the account may not send', async () => {
    await join('one@valley.test');
    await join('two@valley.test');
    calls.length = 0;
    refusals = [{ status: 429, type: 'TooManyRequestsException' }, { status: 400, type: 'BadRequestException', to: 'two@valley.test' }];
    const busy = (await asOperator('post', '', { subject: 'Third', body: 'Text' }).expect(201)).body.id;
    for (let i = 0; i < 40 && refusals.length === 2; i++) await new Promise((r) => setTimeout(r, 100));
    await asOperator('post', '', { subject: 'At the same time', body: 'Text' }).expect(409);
    await s.get(UpdatesSender).run();
    expect(await finished(busy)).toMatchObject({ status: 'sent', sent: 2, failed: 1 });
    expect(calls.map((c) => c.to[0]).sort()).toEqual(['one@valley.test', 'pat@harbor.test']);

    refusals = [{ status: 400, type: 'SendingPausedException' }];
    const paused = (await asOperator('post', '', { subject: 'Fourth', body: 'Text' }).expect(201)).body.id;
    expect(await finished(paused)).toMatchObject({ status: 'stopped', sent: 0, failed: 0, stoppedWhy: expect.stringMatching(/Amazon/) });
  });

  it('does not let one address that has to wait hold up the others, and gives up on it after a day', async () => {
    const mail = s.get(SystemMailService);
    const real = mail.sendBulk.bind(mail);
    const busy = vi.spyOn(mail, 'sendBulk').mockImplementation((to, ...rest) => (to === 'one@valley.test' ? Promise.resolve({ is: 'postponed', why: '450 one@valley.test is busy' }) : real(to, ...rest)));
    const { id } = (await asOperator('post', '', { subject: 'Fifth', body: 'Text' }).expect(201)).body;
    const now = async () => (await asOperator('get', '').expect(200)).body.items.find((x: any) => x.id === id);
    for (let i = 0; i < 60 && !(await now()).stoppedWhy; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await now()).toMatchObject({ status: 'sending', sent: 2, failed: 0, stoppedWhy: expect.stringMatching(/^Waiting.*the address is busy/) });
    await db(`UPDATE platform.updates SET created_at = created_at - interval '25 hours' WHERE id = $1`, [id]);
    await db(`UPDATE platform.update_subscribers SET confirmed_at = confirmed_at - interval '26 hours'`);
    await s.get(UpdatesSender).run();
    expect(await now()).toMatchObject({ status: 'sent', sent: 2, failed: 1, stoppedWhy: null });
    busy.mockRestore();
  });

  it('forgets an address on request, and is only for operators', async () => {
    await asOperator('delete', '/subscribers', { email: 'ONE@valley.test' }).expect(200);
    expect(await statusOf('one@valley.test')).toBeUndefined();
    await asOperator('delete', '/subscribers', { email: 'one@valley.test' }).expect(404);
    await web().get('/v1/operator/updates').expect(401);
    await s.api('get', '/v1/operator/updates').expect(401);
  });
});

describe('what Amazon reports', () => {
  it('is believed only with a true signature, from our own topic', async () => {
    const good = { eventType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'pat@harbor.test' }] } };
    await fromAmazon(good, { TopicArn: 'arn:aws:sns:us-east-1:999:other' }).expect(403);
    await fromAmazon(good, { SigningCertURL: 'https://evil.test/x.pem' }).expect(403);
    await web().post('/v1/webhooks/ses').set('Content-Type', 'text/plain').send(JSON.stringify({ Type: 'Notification', TopicArn: TOPIC, Message: JSON.stringify(good), MessageId: 'x', Timestamp: 'x', SignatureVersion: '2', Signature: 'AAAA', SigningCertURL: 'https://sns.us-east-1.amazonaws.com/a.pem' })).expect(403);
    await web().post('/v1/webhooks/ses').set('Content-Type', 'text/plain').send('not json').expect(400);
    expect(await db('SELECT 1 FROM platform.email_blocks WHERE email_hash = sha256($1)', [Buffer.from('pat@harbor.test')])).toEqual([]);
  });

  it('opens the subscription by itself', async () => {
    const read = vi.mocked(s.get(SesEventsController).read);
    read.mockClear();
    await fromAmazon({}, { Type: 'SubscriptionConfirmation', Token: 't', SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t' }).expect(200);
    expect(read).toHaveBeenCalledWith('https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=t');
  });

  it('shows an admin that an invitation did not arrive, until one does', async () => {
    const { id } = (await s.api('post', '/v1/users', { name: 'Typo', email: 'typo@acme.test', role: 'rep' }).expect(201)).body;
    await mailTo('typo@acme.test');
    const problem = async () => (await s.api('get', '/v1/users').expect(200)).body.items.find((u: any) => u.id === id).email_bounced;
    expect(await problem()).toBe(false);
    await bounce('typo@acme.test', 'Transient').expect(200);
    expect(await problem()).toBe(false);
    await bounce('typo@acme.test').expect(200);
    expect(await problem()).toBe(true);
    // Notices stop, and what somebody asked for is still tried.
    const mail = s.get(SystemMailService);
    const text = { text: 'x', html: 'x' };
    expect(await mail.send('typo@acme.test', 'Weekly', text, { isNotice: true })).toBe(false);
    expect(await mail.send('typo@acme.test', 'Asked for', text)).toBe(true);
    await fromAmazon({ eventType: 'Delivery', delivery: { recipients: ['typo@acme.test'] } }).expect(200);
    expect(await problem()).toBe(false);
  });
});

describe('what is kept', () => {
  it('ends when the time is over: 30 days without a confirmation, a year after leaving', async () => {
    await db(`UPDATE platform.update_subscribers SET asked_at = now() - interval '31 days' WHERE email_norm = 'stranger@harbor.test'`);
    await db(`UPDATE platform.update_subscribers SET left_at = now() - interval '13 months' WHERE email_norm = 'ana@valley.test'`);
    await s.get(PlatformService).forgetOld();
    expect(await statusOf('stranger@harbor.test')).toBeUndefined();
    expect(await statusOf('ana@valley.test')).toBeUndefined();
    expect(await statusOf('pat@harbor.test')).toBe('confirmed');
  });

  it('does not outlive the workspace of the person who asked inside it', async () => {
    await s.api('put', '/v1/updates/mine', { on: true }).expect(200);
    expect(await statusOf('admin@acme.test')).toBe('waiting');
    const src = await db(`SELECT pg_get_functiondef('platform.finish_tenant_deletion(uuid)'::regprocedure) AS f`);
    expect(src[0].f).toContain('update_subscribers');
    expect(TENANT).toBeTruthy();
  });
});
