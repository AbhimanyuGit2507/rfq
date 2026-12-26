import { HttpStatus, Injectable } from '@nestjs/common';
import crypto from 'node:crypto';
import { constantTimeEqual, sha256Hex } from '../../common/crypto.js';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { AuditService } from '../audit/audit.service.js';
import { isConfigured, PROVIDERS, type ProviderId, readIdToken, tokenRequest } from '../mail/providers.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { type AuthenticatedSession, AuthService, type From } from './auth.service.js';

const NAMES: Record<ProviderId, string> = { google: 'Google', microsoft: 'Microsoft' };
export const SIGN_IN_PROVIDERS = Object.keys(NAMES) as [ProviderId, ...ProviderId[]];

const MINUTES_TO_ANSWER = 10;
/** Clocks differ a little. */
const LEEWAY_SECONDS = 60;

type Purpose = { kind: 'sign_in' } | { kind: 'join'; invitation: string; name?: string } | { kind: 'connect'; userId: string };

interface Pending {
  provider: ProviderId;
  purpose: Purpose;
  nonce: string;
  verifier: string;
  /** Hash of the cookie of the browser that asked. */
  browser: string;
}

interface Account {
  subject: string;
  email: string;
  /** Every address the provider names, for telling whether an invitation is meant for this account. */
  addresses: string[];
  /** The provider itself answers for who holds this address, so it may stand in for the password the first time. */
  isAuthoritative: boolean;
}

export type Finished =
  | { done: 'signed_in'; sessionToken: string; csrfToken: string; to: string }
  | { done: 'code_needed'; pendingToken: string }
  | { done: 'connected'; name: string };

const redirectUri = () => `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/sign-in/callback`;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const norm = (email: string) => email.trim().toLowerCase();
const refuse = (message: string) => new AppError('FORBIDDEN', message, HttpStatus.FORBIDDEN);
const taken = (name: string) =>
  new AppError('INVALID_TRANSITION', `This ${name} account is already connected to another person, or you have another ${name} account connected.`, HttpStatus.CONFLICT);

/** Signing in with Google or Microsoft (ADR-042). */
@Injectable()
export class ProviderSignInService {
  constructor(
    private readonly auth: AuthService,
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly mail: SystemMailService,
  ) {}

  available() {
    return SIGN_IN_PROVIDERS.filter(isConfigured).map((id) => ({ id, name: NAMES[id] }));
  }

  /** Where to send the browser, and the cookie that ties the answer to it. */
  async start(provider: ProviderId, purpose: Purpose): Promise<{ url: string; browser: string }> {
    if (!isConfigured(provider)) throw new AppError('VALIDATION_FAILED', `Signing in with ${NAMES[provider]} is not set up on this server`, HttpStatus.BAD_REQUEST);
    const [state, nonce, verifier, browser] = Array.from({ length: 4 }, () => crypto.randomBytes(32).toString('base64url')) as [string, string, string, string];
    const pending: Pending = { provider, purpose, nonce, verifier, browser: sha256Hex(browser) };
    await this.redis.getClient().set(`cd:sso:${sha256Hex(state)}`, JSON.stringify(pending), 'EX', MINUTES_TO_ANSWER * 60);
    const url = new URL(PROVIDERS[provider].authorizeUrl);
    url.search = new URLSearchParams({
      client_id: PROVIDERS[provider].client().id,
      redirect_uri: redirectUri(),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return { url: url.toString(), browser };
  }

  async connect(session: AuthenticatedSession, provider: ProviderId, password: string) {
    const identity = await this.platform.lookupLogin(session.email);
    // Who has no password signed in with the other provider, and has nothing else to show.
    if (identity?.password_hash) await this.auth.confirmPassword(session, password);
    return this.start(provider, { kind: 'connect', userId: session.userId });
  }

  async finish(answer: { code: string; state: string }, browser: string, session: AuthenticatedSession | null, from: From): Promise<Finished> {
    const raw = await this.redis.getClient().getdel(`cd:sso:${sha256Hex(answer.state)}`);
    const pending = raw ? (JSON.parse(raw) as Pending) : null;
    if (!pending || !constantTimeEqual(pending.browser, sha256Hex(browser))) {
      throw new AppError('VALIDATION_FAILED', 'This sign-in took too long or was started in another browser. Try again.', HttpStatus.BAD_REQUEST);
    }
    const account = await this.accountOf(pending, answer.code);
    switch (pending.purpose.kind) {
      case 'sign_in':
        return this.signIn(pending.provider, account, from);
      case 'join':
        return this.join(pending.provider, account, pending.purpose, from);
      case 'connect':
        if (session?.userId !== pending.purpose.userId) throw refuse('Someone else is signed in on this computer now. Sign in again, then connect the account.');
        return this.finishConnect(pending.provider, account, session);
    }
  }

  async disconnect(session: AuthenticatedSession, provider: ProviderId): Promise<void> {
    if (!(await this.platform.unlinkSignIn(session.userId, provider))) {
      throw new AppError('INVALID_TRANSITION', `Choose a password first. ${NAMES[provider]} is your only way to sign in.`, HttpStatus.CONFLICT);
    }
    await this.log(session.tenantId, session.userId, 'auth.account_disconnected', provider);
  }

  private async signIn(provider: ProviderId, account: Account, from: From): Promise<Finished> {
    const known = await this.platform.findLinkedSignIn(provider, account.subject);
    const identity = known ? await this.platform.lookupLogin(known) : account.isAuthoritative ? await this.platform.lookupLogin(account.email) : null;
    if (!identity) {
      throw refuse(`This ${NAMES[provider]} account is not connected to anyone here yet. Sign in with your password, then connect it under Your account. If you were invited, open the link in your invitation.`);
    }
    if (identity.disabled) throw refuse('You no longer have access. Ask an admin at your company.');
    if (!known) {
      // Somebody invited accepts the invitation first. It is what shows that the address is theirs.
      if (!identity.password_hash && (await this.platform.listLinkedSignIns(identity.user_id)).length === 0) {
        throw refuse('Open the link in your invitation first. You can join with this account there.');
      }
      if (!(await this.platform.linkSignIn(identity.user_id, provider, account.subject, account.email))) {
        throw refuse(`Another ${NAMES[provider]} account is connected for this person. Sign in with that one or with your password.`);
      }
      await this.log(identity.tenant_id, identity.user_id, 'auth.account_connected', provider, account.email);
      await this.tell(norm(account.email), provider, account.email);
    }
    const res = await this.auth.enter(identity, known ?? norm(account.email), from);
    return res.mfaRequired ? { done: 'code_needed', pendingToken: res.pendingToken } : { done: 'signed_in', sessionToken: res.sessionToken, csrfToken: res.csrfToken, to: '/today' };
  }

  private async join(provider: ProviderId, account: Account, p: { invitation: string; name?: string }, from: From): Promise<Finished> {
    const link = await this.auth.checkPasswordLink(p.invitation);
    if (!link.invited) throw refuse('This link is for choosing a new password, not for joining.');
    if (!account.addresses.includes(norm(link.email))) {
      throw refuse(`The invitation is for ${link.email}. Choose that ${NAMES[provider]} account, or join with a password.`);
    }
    // The invitation may only join somebody: an account that is already somebody else's here stays theirs.
    if (await this.platform.findLinkedSignIn(provider, account.subject)) throw taken(NAMES[provider]);
    const signIn = await this.auth.joinWithAccount(p.invitation, { provider, subject: account.subject, email: account.email }, { ...from, name: p.name });
    // Whoever opens a new workspace starts by setting it up.
    return { done: 'signed_in', sessionToken: signIn.sessionToken, csrfToken: signIn.csrfToken, to: link.role === 'admin' && !link.invitedBy ? '/onboarding' : '/today' };
  }

  private async finishConnect(provider: ProviderId, account: Account, session: AuthenticatedSession): Promise<Finished> {
    if (!(await this.platform.linkSignIn(session.userId, provider, account.subject, account.email))) throw taken(NAMES[provider]);
    await this.log(session.tenantId, session.userId, 'auth.account_connected', provider, account.email);
    await this.tell(session.email, provider, account.email);
    return { done: 'connected', name: NAMES[provider] };
  }

  /** A connected account still opens the door after a new password, so its owner has to hear of it. */
  private async tell(to: string, provider: ProviderId, email: string): Promise<void> {
    const title = `A ${NAMES[provider]} account was connected to your sign-in`;
    await this.mail.send(
      to,
      title,
      systemMail({
        title,
        lines: [`You can now sign in to Counterdesk with the ${NAMES[provider]} account ${email}.`],
        button: { label: 'Open your account', url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/email` },
        after: 'If this was not you, disconnect it under Your account, choose a new password, and tell your admin at once.',
      }),
    );
  }

  /** Trades the code for the account that was chosen, and checks that the answer was made for this request. */
  private async accountOf(pending: Pending, code: string): Promise<Account> {
    const { provider } = pending;
    const notConfirmed = () => new AppError('UNAUTHENTICATED', `${NAMES[provider]} did not confirm the sign-in. Try again.`, HttpStatus.UNAUTHORIZED);
    let c: Record<string, unknown>;
    try {
      const body = await tokenRequest(provider, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: pending.verifier });
      // It comes from the provider directly over TLS, so its signature needs no check (OpenID Connect Core 3.1.3.7).
      c = readIdToken(body.id_token);
    } catch (err) {
      logJson('warn', 'A provider sign-in failed', { provider, err: err instanceof Error ? err.message : String(err) });
      throw notConfirmed();
    }
    const issuers = provider === 'google' ? ['https://accounts.google.com', 'accounts.google.com'] : [`https://login.microsoftonline.com/${text(c.tid)}/v2.0`];
    const subject = provider === 'google' ? text(c.sub) : text(c.tid) && text(c.oid) && `${text(c.tid)}/${text(c.oid)}`;
    const isMeantForUs =
      issuers.includes(text(c.iss)) && c.aud === PROVIDERS[provider].client().id && c.nonce === pending.nonce && Number(c.exp) > Date.now() / 1000 - LEEWAY_SECONDS;
    const addresses = [c.email, c.preferred_username].map((a) => norm(text(a))).filter((a) => a.includes('@'));
    if (!subject || !isMeantForUs || addresses.length === 0) throw notConfirmed();
    return { subject, email: text(c.email) || text(c.preferred_username), addresses, isAuthoritative: isAuthoritative(provider, c) };
  }

  private async log(tenantId: string, userId: string, action: string, provider: ProviderId, email?: string): Promise<void> {
    await this.tenancy.withTenant(tenantId, (tx) =>
      this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action, entity: 'user', entityId: userId, after: { provider: NAMES[provider], email } }),
    );
  }
}

/**
 * Google answers for its own mailboxes and for companies whose mail it runs. Microsoft lets the admin of any
 * company write any address on an account, and says only with `xms_edov` that the company has proven the domain.
 */
function isAuthoritative(provider: ProviderId, c: Record<string, unknown>): boolean {
  const email = norm(text(c.email));
  if (!email) return false;
  if (provider === 'google') return c.email_verified === true && (email.endsWith('@gmail.com') || text(c.hd) !== '');
  return [true, 1, '1', 'true'].includes(c.xms_edov as boolean);
}
