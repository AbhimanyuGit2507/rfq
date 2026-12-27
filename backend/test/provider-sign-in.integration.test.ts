import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

/** Signing in with Google or Microsoft (ADR-042). Both are stood in for: a code stands for the account that chose it. */
type Provider = 'google' | 'microsoft';
type Claims = Record<string, unknown>;
const TENANT_AT_MICROSOFT = '11111111-1111-4111-8111-111111111111';
const CLIENT: Record<Provider, string> = { google: 'google-client', microsoft: 'ms-client' };
const issued = new Map<string, { claims: Claims; challenge: string }>();

const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://oauth2.googleapis.com/token') && !url.startsWith('https://login.microsoftonline.com/')) return realFetch(input, init);
  const form = new URLSearchParams(String(init?.body));
  const code = issued.get(form.get('code') ?? '');
  issued.delete(form.get('code') ?? '');
  const proof = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
  if (!code || proof !== code.challenge || form.get('redirect_uri') !== 'http://localhost:5173/sign-in/callback') return Response.json({ error: 'invalid_grant' }, { status: 400 });
  return Response.json({ access_token: 'unused', id_token: `x.${Buffer.from(JSON.stringify(code.claims)).toString('base64url')}.y` });
});

let s: Stack;
const http = () => request(s.app.getHttpServer());
const secondsFromNow = (n: number) => Math.floor(Date.now() / 1000) + n;

/** One browser: keeps its cookies, and answers the provider's page as the given account. */
let browsers = 0;
function browser() {
  // Each at its own address, as sign-ins are counted by address.
  const address = `10.0.0.${++browsers}`;
  const jar = new Map<string, string>();
  let csrf = '';
  const call = async (method: 'get' | 'post' | 'delete', url: string, body?: object) => {
    const res = await http()[method](url).set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`)).set('X-CSRF-Token', csrf).set('X-Forwarded-For', address).send(body);
    for (const c of (res.headers['set-cookie'] ?? []) as unknown as string[]) {
      const [name, value] = c.split(';')[0]!.split('=') as [string, string];
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    if (res.body?.csrfToken) csrf = res.body.csrfToken;
    return res;
  };
  /** What the provider would send back after this account was chosen. */
  const choose = (provider: Provider, url: string, account: Claims) => {
    const q = new URL(url).searchParams;
    const code = crypto.randomUUID();
    const standard = provider === 'google'
      ? { iss: 'https://accounts.google.com' }
      : { iss: `https://login.microsoftonline.com/${TENANT_AT_MICROSOFT}/v2.0`, tid: TENANT_AT_MICROSOFT };
    issued.set(code, { challenge: q.get('code_challenge')!, claims: { aud: CLIENT[provider], exp: secondsFromNow(300), nonce: q.get('nonce'), ...standard, ...account } });
    return { code, state: q.get('state')! };
  };
  const signIn = async (provider: Provider, account: Claims, start: object = {}) => {
    const { body, status } = await call('post', `/v1/auth/providers/${provider}/start`, start);
    expect(status, JSON.stringify(body)).toBe(200);
    return call('post', '/v1/auth/providers/callback', choose(provider, body.url, account));
  };
  return { call, choose, signIn, me: () => call('get', '/v1/auth/me') };
}

const addUser = async (email: string, role = 'rep') => {
  const id = crypto.randomUUID();
  await s.get(TenancyService).withTenant(TENANT, (tx) => tx.user.create({ data: { id, tenant_id: TENANT, name: email.split('@')[0]!, email, role } }));
  await s.get(PlatformService).createIdentity(id, TENANT, email, await s.get(AuthService).hashPassword('A-long-password-1'));
  return id;
};
const withPassword = async (email: string) => {
  const b = browser();
  expect((await b.call('post', '/v1/auth/login', { email, password: 'A-long-password-1' })).status).toBe(200);
  return b;
};
const invite = async (email: string, role = 'rep') => {
  const res = await s.api('post', '/v1/users/invite', { role, people: [{ email, name: 'New Person' }] }).expect(201);
  return new URL(res.body.items[0].passwordLink.url).hash.slice(1);
};
const person = async (email: string) => (await s.api('get', '/v1/users').expect(200)).body.items.find((p: any) => p.email === email);

const google = (sub: string, email: string, more: Claims = {}): Claims => ({ sub, email, email_verified: true, hd: email.split('@')[1], ...more });
const microsoft = (oid: string, email: string, more: Claims = {}): Claims => ({ sub: `pairwise-${oid}`, oid, email, preferred_username: email, ...more });

beforeAll(async () => {
  s = await startStack({
    TRUST_PROXY_HOPS: '1',
    GOOGLE_OAUTH_CLIENT_ID: CLIENT.google, GOOGLE_OAUTH_CLIENT_SECRET: 'secret', MICROSOFT_OAUTH_CLIENT_ID: CLIENT.microsoft, MICROSOFT_OAUTH_CLIENT_SECRET: 'secret',
  });
});
afterAll(() => s?.close());

describe('signing in', () => {
  it('offers what the server is set up for, and asks for no more than who it is', async () => {
    expect((await http().get('/v1/auth/providers').expect(200)).body).toEqual({ items: [{ id: 'google', name: 'Google' }, { id: 'microsoft', name: 'Microsoft' }] });
    const { body } = await browser().call('post', '/v1/auth/providers/google/start', {});
    const q = new URL(body.url).searchParams;
    expect(q.get('scope')).toBe('openid email profile');
    expect(q.get('code_challenge_method')).toBe('S256');
    await http().post('/v1/auth/providers/facebook/start').send({}).expect(400);
  });

  it('lets someone in whose company address the provider itself vouches for, and knows the account from then on', async () => {
    await addUser('gina@acme.test');
    const b = browser();
    const res = await b.signIn('google', google('g-gina', 'Gina@acme.test'));
    expect(res.body).toMatchObject({ done: 'signed_in', csrfToken: expect.any(String) });
    expect((await b.me()).body.user).toMatchObject({ email: 'gina@acme.test', signIn: { password: true, accounts: [{ provider: 'google', email: 'Gina@acme.test' }] } });
    // The address at the provider can change. The account is still the same one.
    expect((await browser().signIn('google', google('g-gina', 'gina.new@acme.test'))).body.done).toBe('signed_in');
    // Another account that now has the old address is somebody else.
    expect((await browser().signIn('google', google('g-other', 'gina@acme.test'))).status).toBe(403);
  });

  it('does not believe an address the provider only repeats', async () => {
    await addUser('max@acme.test');
    const refused = await browser().signIn('microsoft', microsoft('o-attacker', 'max@acme.test'));
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain('Sign in with your password');
    expect((await browser().signIn('google', google('g-x', 'max@acme.test', { email_verified: false }))).status).toBe(403);
    // Verified once, by a Google account that is not the company's.
    expect((await browser().signIn('google', google('g-y', 'max@acme.test', { hd: undefined }))).status).toBe(403);
    expect((await browser().signIn('microsoft', microsoft('o-max', 'max@acme.test', { xms_edov: true }))).body.done).toBe('signed_in');
  });

  it('refuses people without an account, and those who are blocked', async () => {
    expect((await browser().signIn('google', google('g-nobody', 'nobody@acme.test'))).status).toBe(403);
    const id = await addUser('bo@acme.test');
    expect((await browser().signIn('google', google('g-bo', 'bo@acme.test'))).body.done).toBe('signed_in');
    await s.api('patch', `/v1/users/${id}`, { status: 'disabled' }).expect(200);
    expect((await browser().signIn('google', google('g-bo', 'bo@acme.test'))).status).toBe(403);
  });

  it('still asks for the code of someone who has two-factor authentication here', async () => {
    await addUser('tara@acme.test');
    const b = await withPassword('tara@acme.test');
    const { secretBase32 } = (await b.call('post', '/v1/auth/mfa/setup')).body;
    const code = () => new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secretBase32) }).generate();
    expect((await b.call('post', '/v1/auth/mfa/confirm', { secretBase32, code: code(), password: 'A-long-password-1' })).status).toBe(201);
    const next = browser();
    const res = await next.signIn('google', google('g-tara', 'tara@acme.test'));
    expect(res.body).toEqual({ done: 'code_needed', pendingToken: expect.any(String) });
    expect((await next.me()).status).toBe(401);
    expect((await next.call('post', '/v1/auth/mfa', { pendingToken: res.body.pendingToken, code: code() })).status).toBe(200);
    expect((await next.me()).status).toBe(200);
  });

  it('takes an answer once, only in the browser that asked, and only when it was made for this', async () => {
    await addUser('cy@acme.test');
    const account = google('g-cy', 'cy@acme.test');
    const [mine, theirs] = [browser(), browser()];
    const begin = async () => (await mine.call('post', '/v1/auth/providers/google/start', {})).body.url as string;
    const finish = (b: typeof mine, answer: object) => b.call('post', '/v1/auth/providers/callback', answer);
    // Somebody sends a colleague the end of their own sign-in.
    expect((await finish(theirs, mine.choose('google', await begin(), account))).status).toBe(400);
    const answer = mine.choose('google', await begin(), account);
    expect((await finish(mine, answer)).status).toBe(200);
    expect((await finish(mine, answer)).status).toBe(400);
    for (const wrong of [{ nonce: 'other' }, { aud: 'other-app' }, { exp: secondsFromNow(-600) }, { iss: 'https://evil.test' }, { sub: undefined }]) {
      expect((await finish(mine, mine.choose('google', await begin(), { ...account, ...wrong }))).status, JSON.stringify(wrong)).toBe(401);
    }
    const ms = (await mine.call('post', '/v1/auth/providers/microsoft/start', {})).body.url;
    expect((await finish(mine, mine.choose('microsoft', ms, microsoft('o', 'cy@acme.test', { xms_edov: true, tid: crypto.randomUUID() })))).status).toBe(401);
  });
});

describe('connecting an account', () => {
  it('takes the password once, and then the account is enough', async () => {
    await addUser('nora@acme.test');
    const b = await withPassword('nora@acme.test');
    expect((await b.call('post', '/v1/auth/providers/microsoft/connect', { password: 'wrong' })).status).toBe(403);
    const connect = async (who: typeof b, account: Claims) => {
      const { body } = await who.call('post', '/v1/auth/providers/microsoft/connect', { password: 'A-long-password-1' });
      return who.call('post', '/v1/auth/providers/callback', who.choose('microsoft', body.url, account));
    };
    // The address may be a different one: they have shown that both are theirs.
    expect((await connect(b, microsoft('o-nora', 'nora@holding.test'))).body).toEqual({ done: 'connected', name: 'Microsoft' });
    expect((await browser().signIn('microsoft', microsoft('o-nora', 'nora@holding.test'))).body.done).toBe('signed_in');

    await addUser('omar@acme.test');
    const taken = await connect(await withPassword('omar@acme.test'), microsoft('o-nora', 'nora@holding.test'));
    expect(taken.status).toBe(409);

    // An answer that comes back after somebody else signed in on this computer connects nothing.
    const { body } = await b.call('post', '/v1/auth/providers/google/connect', { password: 'A-long-password-1' });
    const answer = b.choose('google', body.url, google('g-nora', 'nora@acme.test'));
    await b.call('post', '/v1/auth/login', { email: 'omar@acme.test', password: 'A-long-password-1' });
    expect((await b.call('post', '/v1/auth/providers/callback', answer)).status).toBe(403);
  });

  it('is told to the person by email, so that nobody else can do it unnoticed', async () => {
    const mail = s.get(SystemMailService);
    const [send, sent] = [mail.send, [] as Array<{ to: string; subject: string; text: string }>];
    mail.send = async (to, subject, body) => {
      sent.push({ to, subject, text: body.text });
      return true;
    };
    try {
      await addUser('tess@acme.test');
      const b = await withPassword('tess@acme.test');
      const { body } = await b.call('post', '/v1/auth/providers/google/connect', { password: 'A-long-password-1' });
      expect((await b.call('post', '/v1/auth/providers/callback', b.choose('google', body.url, google('g-thief', 'thief@else.test')))).body.done).toBe('connected');
      expect(sent).toEqual([{ to: 'tess@acme.test', subject: 'A Google account was connected to your sign-in', text: expect.stringContaining('thief@else.test') }]);
      // The first sign-in with an account connects it as well. After that there is nothing new to tell.
      expect((await browser().signIn('microsoft', microsoft('o-tess', 'tess@acme.test', { xms_edov: true }))).body.done).toBe('signed_in');
      expect((await browser().signIn('microsoft', microsoft('o-tess', 'tess@acme.test', { xms_edov: true }))).body.done).toBe('signed_in');
      expect(sent.map((m) => m.subject)).toEqual(['A Google account was connected to your sign-in', 'A Microsoft account was connected to your sign-in']);
    } finally {
      mail.send = send;
    }
  });

  it('can be undone, as long as there is another way in', async () => {
    const b = await withPassword('nora@acme.test');
    expect((await b.call('delete', '/v1/auth/providers/microsoft')).status).toBe(200);
    expect((await browser().signIn('microsoft', microsoft('o-nora', 'nora@holding.test'))).status).toBe(403);
    expect((await b.me()).body.user.signIn).toEqual({ password: true, accounts: [] });
  });
});

describe('an invitation', () => {
  it('can be accepted without choosing a password', async () => {
    const token = await invite('ivy@acme.test');
    // The wrong account does not use the invitation up.
    const wrong = await browser().signIn('microsoft', microsoft('o-else', 'someone@else.test'), { invitation: token });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.message).toContain('ivy@acme.test');
    const b = browser();
    expect((await b.signIn('microsoft', microsoft('o-ivy', 'Ivy@acme.test'), { invitation: token, name: 'Ivy Chen' })).body).toMatchObject({ done: 'signed_in', to: '/today' });
    expect((await b.me()).body.user).toMatchObject({ name: 'Ivy Chen', signIn: { password: false, accounts: [{ provider: 'microsoft' }] } });
    expect(await person('ivy@acme.test')).toMatchObject({ status: 'active', name: 'Ivy Chen', invite_expires_at: null });
    // Joined for good: the invitation is used up and cannot be taken back.
    expect((await browser().signIn('microsoft', microsoft('o-ivy2', 'ivy@acme.test'), { invitation: token })).status).toBe(410);
    await s.api('delete', `/v1/users/${(await person('ivy@acme.test')).id}`).expect(409);
    // Their only way in stays.
    expect((await b.call('delete', '/v1/auth/providers/microsoft')).status).toBe(409);
    expect((await browser().call('post', '/v1/auth/login', { email: 'ivy@acme.test', password: 'A-long-password-1' })).status).toBe(401);
    // Blocked and allowed again, they are a member and not somebody invited.
    const { id } = await person('ivy@acme.test');
    await s.api('patch', `/v1/users/${id}`, { status: 'disabled' }).expect(200);
    await s.api('patch', `/v1/users/${id}`, { status: 'active' }).expect(200);
    expect((await person('ivy@acme.test')).status).toBe('active');
  });

  it('is needed the first time, even with the right address', async () => {
    await invite('jo@acme.test');
    const res = await browser().signIn('google', google('g-jo', 'jo@acme.test'));
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('invitation');
    expect((await person('jo@acme.test')).status).toBe('invited');
  });
});
