import { HttpStatus, Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { Permission, ROLE_PERMISSIONS, UserRole, UserRoleSchema, planState } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual, decryptAesGcm, encryptAesGcm, sha256Bytes, sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { networkOf } from '../../common/network.js';
import { AuditService } from '../audit/audit.service.js';
import { planRow, termsOf } from '../billing/plan.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { type PlatformLoginRecord, PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

// Pre-computed Argon2id dummy hash so non-existent emails execute constant-time verification (§9.1)
export const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQxMjM0NTY3OA$6d5xH8p7d9wE2c5tV2j1m4h8r3v9n0p2s4x6c8v1b3n';

/** Wrong codes allowed for one sign-in, and for one user across sign-ins in the lock window. */
const MFA_MAX_PER_CHALLENGE = 5;
const MFA_MAX_PER_USER = 10;
const MFA_LOCK_SECONDS = 15 * 60;

/** Wrong passwords for one person from one address before that address has to wait. */
const PASSWORD_TRIES = 10;
const PASSWORD_WAIT_SECONDS = 15 * 60;
/** So many addresses getting one person's password wrong within an hour are somebody guessing. */
const GUESSING_PLACES = 10;
const GUESSING_SECONDS = 3600;

const PASSWORD_LINK_DAYS = 3;
/** Someone new may be away. */
const INVITATION_DAYS = 7;

const deadLink = () =>
  new AppError(
    'NOT_FOUND',
    'This link has expired or was already used. Ask your administrator for a new one.',
    HttpStatus.GONE,
  );

export function totpFor(email: string, secret: OTPAuth.Secret): OTPAuth.TOTP {
  return new OTPAuth.TOTP({ issuer: 'Counterdesk', label: email, algorithm: 'SHA1', digits: 6, period: 30, secret });
}

export interface AuthenticatedSession {
  userId: string;
  tenantId: string;
  email: string;
  name: string;
  role: UserRole;
  permissions: readonly Permission[];
  csrfToken: string;
  mfaEnabled: boolean;
  /** The workspace asks everyone for sign-in codes and this person has none yet. */
  mustAddTwoStep: boolean;
  /** People can look and take their data along, and change nothing. */
  planEnded: boolean;
}

/** Where a request came from, for the list of sign-ins. */
export interface From {
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export type Entered =
  | { mfaRequired: true; pendingToken: string }
  | { mfaRequired: false; sessionToken: string; csrfToken: string; session: AuthenticatedSession };

@Injectable()
export class AuthService {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly mail: SystemMailService,
  ) {}

  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }

  deriveCsrfToken(sessionTokenHash: Buffer): string {
    const cfg = getConfig();
    return crypto
      .createHmac('sha256', cfg.SESSION_SECRET)
      .update(sessionTokenHash)
      .digest('hex');
  }

  /**
   * Counts a try before the password is checked, so that parallel guesses cannot slip past the limit. Only
   * where the guesses come from has to wait: knowing somebody's email must not be enough to keep them out.
   */
  private async passwordTries(key: string): Promise<number> {
    const redis = this.redis.getClient();
    try {
      const tries = await redis.incr(key);
      if (tries === 1) await redis.expire(key, PASSWORD_WAIT_SECONDS);
      return tries;
    } catch {
      return 0;
    }
  }

  private async wrongPassword(email: string, placesKey: string, place: string): Promise<void> {
    const redis = this.redis.getClient();
    try {
      await redis.sadd(placesKey, place);
      if ((await redis.ttl(placesKey)) < 0) await redis.expire(placesKey, GUESSING_SECONDS);
    } catch {
      // Without Redis every wrong password counts in the database, wherever it came from.
      await this.platform.recordLoginFailure(email);
    }
  }

  async login(params: From & { email: string; password: string }): Promise<Entered> {
    const who = sha256Hex(params.email.trim().toLowerCase());
    const place = networkOf(params.ip);
    const placesKey = `cd:login:places:${who}`;
    const triesKey = `cd:login:tries:${who}:${place}`;
    const tries = await this.passwordTries(triesKey);
    const identity = await this.platform.lookupLogin(params.email);
    const hashToCheck = identity?.password_hash ?? DUMMY_ARGON2_HASH;

    let passwordValid = false;
    try {
      passwordValid = await argon2.verify(hashToCheck, params.password);
    } catch {
      passwordValid = false;
    }

    const refused = new AppError('UNAUTHENTICATED', 'Invalid email or password', HttpStatus.UNAUTHORIZED);
    if (!identity || identity.disabled || tries > PASSWORD_TRIES) throw refused;
    const closed =
      (identity.locked_until !== null && identity.locked_until > new Date()) ||
      (await this.redis.getClient().scard(placesKey).catch(() => 0)) >= GUESSING_PLACES;
    // Where this person signed in before, they still can while others are guessing.
    if (closed && !(await this.platform.signInAddresses(identity.user_id)).some((ip) => networkOf(ip) === place)) throw refused;

    if (!identity.password_hash || !passwordValid) {
      await this.wrongPassword(params.email, placesKey, place);
      throw refused;
    }

    await this.redis.getClient().del(triesKey, placesKey).catch(() => undefined);
    await this.platform.resetLoginFailures(identity.user_id);
    return this.enter(identity, params.email, params);
  }

  /** For someone who has shown who they are: asks for their code when they have one, and signs them in otherwise. */
  async enter(identity: PlatformLoginRecord, email: string, from: From): Promise<Entered> {
    if (identity.mfa_enabled) {
      const pendingToken = crypto.randomBytes(32).toString('hex');
      await this.redis.getClient().set(
        `cd:mfa:${sha256Hex(pendingToken)}`,
        JSON.stringify({ userId: identity.user_id, tenantId: identity.tenant_id, email }),
        'EX',
        300,
      );
      return { mfaRequired: true, pendingToken };
    }

    return this.issueSession({
      userId: identity.user_id,
      tenantId: identity.tenant_id,
      mfaEnabled: false,
      ip: from.ip,
      userAgent: from.userAgent,
      requestId: from.requestId,
    });
  }

  async verifyMfa(params: {
    pendingToken: string;
    code: string;
    ip?: string | null;
    userAgent?: string | null;
    requestId?: string | null;
  }): Promise<{ mfaRequired: false; sessionToken: string; csrfToken: string; session: AuthenticatedSession }> {
    const key = `cd:mfa:${sha256Hex(params.pendingToken)}`;
    const raw = await this.redis.getClient().get(key);
    if (!raw) {
      throw new AppError('UNAUTHENTICATED', 'MFA challenge expired or invalid', HttpStatus.UNAUTHORIZED);
    }
    const pending = JSON.parse(raw) as { userId: string; tenantId: string; email: string };
    const identity = await this.platform.lookupLogin(pending.email);
    if (!identity || identity.disabled || !identity.mfa_secret_enc) {
      throw new AppError('UNAUTHENTICATED', 'Invalid MFA state', HttpStatus.UNAUTHORIZED);
    }

    // Counted before the code is checked, so parallel guesses cannot slip past the limit.
    const redis = this.redis.getClient();
    const tries = await redis.incr(`${key}:tries`);
    if (tries === 1) await redis.expire(`${key}:tries`, 300);
    if (tries > MFA_MAX_PER_CHALLENGE) {
      await redis.del(key);
      throw new AppError('UNAUTHENTICATED', 'Too many wrong codes. Sign in again.', HttpStatus.UNAUTHORIZED);
    }
    if (!(await this.checkSecondFactor(identity.user_id, pending.email, identity.mfa_secret_enc, params.code))) {
      throw new AppError('UNAUTHENTICATED', 'Invalid authenticator code', HttpStatus.UNAUTHORIZED);
    }

    await this.redis.getClient().del(key);
    return this.issueSession({
      userId: identity.user_id,
      tenantId: identity.tenant_id,
      mfaEnabled: true,
      ip: params.ip,
      userAgent: params.userAgent,
      requestId: params.requestId,
    });
  }

  /**
   * Checks a code against the user's stored authenticator. Signing in again does not clear the
   * per-user count, so knowing the password does not buy more guesses; and a code works once.
   */
  private async checkSecondFactor(userId: string, email: string, secretEnc: Buffer, code: string): Promise<boolean> {
    const redis = this.redis.getClient();
    const failKey = `cd:mfa:fail:${userId}`;
    const failures = await redis.incr(failKey);
    if (failures === 1) await redis.expire(failKey, MFA_LOCK_SECONDS);
    if (failures > MFA_MAX_PER_USER) {
      throw new AppError('RATE_LIMITED', 'Too many wrong codes. Try again in 15 minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const cfg = getConfig();
    const secret = decryptAesGcm(secretEnc, cfg.TOKEN_ENCRYPTION_KEY, cfg.TOKEN_ENCRYPTION_KEY_PREVIOUS);
    if (totpFor(email, OTPAuth.Secret.fromBase32(secret)).validate({ token: code, window: 1 }) === null) return false;
    if ((await redis.set(`cd:mfa:used:${userId}:${code}`, '1', 'EX', 120, 'NX')) !== 'OK') return false;
    await redis.del(failKey);
    return true;
  }

  async setupMfa(userId: string, email: string): Promise<{ secretBase32: string; otpauthUri: string }> {
    const secret = new OTPAuth.Secret({ size: 20 });
    const totp = totpFor(email, secret);
    return {
      secretBase32: secret.base32,
      otpauthUri: totp.toString(),
    };
  }

  /** Turns on an authenticator, or replaces one when `currentCode` proves the existing one is at hand. */
  async confirmMfa(
    session: AuthenticatedSession,
    params: { secretBase32: string; code: string; currentCode?: string; password?: string },
  ): Promise<void> {
    const { userId, tenantId, email } = session;
    const { secretBase32, code } = params;
    const identity = await this.platform.lookupLogin(email);
    if (!identity || identity.user_id !== userId) {
      throw new AppError('UNAUTHENTICATED', 'Invalid MFA state', HttpStatus.UNAUTHORIZED);
    }
    if (identity.mfa_secret_enc) {
      const proven =
        params.currentCode !== undefined &&
        (await this.checkSecondFactor(userId, email, identity.mfa_secret_enc, params.currentCode));
      if (!proven) {
        throw new AppError(
          'FORBIDDEN',
          'Enter a code from your current authenticator to replace it',
          HttpStatus.FORBIDDEN,
        );
      }
    } else if (identity.password_hash) {
      await this.confirmPassword(session, params.password ?? '');
    }
    if (totpFor(email, OTPAuth.Secret.fromBase32(secretBase32)).validate({ token: code, window: 1 }) === null) {
      throw new AppError('VALIDATION_FAILED', 'Invalid TOTP verification code', HttpStatus.BAD_REQUEST);
    }
    const cfg = getConfig();
    const enc = encryptAesGcm(secretBase32, cfg.TOKEN_ENCRYPTION_KEY);
    await this.platform.setMfaSecret(userId, enc);
    await this.tenancy.withTenant(tenantId, async (tx) => {
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: identity.mfa_secret_enc ? 'auth.mfa_replaced' : 'auth.mfa_enabled',
        entity: 'user',
        entityId: userId,
      });
    });
  }

  private async issueSession(params: {
    userId: string;
    tenantId: string;
    mfaEnabled: boolean;
    ip?: string | null;
    userAgent?: string | null;
    requestId?: string | null;
  }): Promise<{ mfaRequired: false; sessionToken: string; csrfToken: string; session: AuthenticatedSession }> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Bytes(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day absolute (§9.1)

    await this.platform.createSession({
      tokenHash,
      userId: params.userId,
      tenantId: params.tenantId,
      expiresAt,
      ip: params.ip,
      userAgent: params.userAgent,
    });

    const user = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const u = await tx.user.findUnique({ where: { id: params.userId } });
      if (!u || u.status === 'disabled') {
        throw new AppError('UNAUTHENTICATED', 'User disabled', HttpStatus.UNAUTHORIZED);
      }
      await tx.user.update({
        where: { id: params.userId },
        data: { last_active_at: new Date() },
      });
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'auth.login',
        entity: 'session',
        entityId: params.userId,
        requestId: params.requestId,
        ip: params.ip,
      });
      return u;
    });

    const role = UserRoleSchema.parse(user.role);
    const csrfToken = this.deriveCsrfToken(tokenHash);
    return {
      mfaRequired: false,
      sessionToken: rawToken,
      csrfToken,
      session: {
        userId: user.id,
        tenantId: user.tenant_id,
        email: user.email,
        name: user.name,
        role,
        permissions: ROLE_PERMISSIONS[role],
        csrfToken,
        mfaEnabled: params.mfaEnabled,
        mustAddTwoStep: false,
        planEnded: false,
      },
    };
  }

  /** `watching` looks at the session without counting as use of it, so that a forgotten tab still signs out. */
  async validateSession(rawToken: string, watching = false): Promise<AuthenticatedSession | null> {
    if (!rawToken) return null;
    const tokenHash = sha256Bytes(rawToken);
    const rec = await this.platform.findSession(tokenHash);
    if (!rec || rec.revoked_at) return null;

    const now = Date.now();
    if (rec.expires_at.getTime() <= now) return null;
    // 12-hour idle timeout (§9.1)
    if (now - rec.last_seen_at.getTime() > 12 * 60 * 60 * 1000) return null;

    if (!watching) await this.platform.touchSession(tokenHash);

    const found = await this.tenancy.withTenant(rec.tenant_id, async (tx) => ({
      user: await tx.user.findUnique({ where: { id: rec.user_id } }),
      settings: await tx.tenantSettings.findUnique({ where: { tenant_id: rec.tenant_id }, select: { require_two_step: true } }),
      plan: await planRow(tx),
    }));
    let user = found.user;

    // Multi-tenant memberships: resolve role from platform.memberships & profile from home tenant (§8.3)
    if (!user) {
      const memberships = await this.platform
        .getPrismaClient()
        .$queryRaw<Array<{ tenant_id: string; role: string }>>`
          SELECT tenant_id, role FROM platform.list_user_memberships(${rec.user_id}::uuid)
        `;
      const targetMembership = memberships.find((m) => m.tenant_id === rec.tenant_id);
      if (!targetMembership) return null;
      const homeRow = memberships[0];
      if (!homeRow) return null;
      const homeUser = await this.tenancy.withTenant(homeRow.tenant_id, (tx) =>
        tx.user.findUnique({ where: { id: rec.user_id } }),
      );
      if (!homeUser || homeUser.status === 'disabled') return null;
      user = {
        ...homeUser,
        tenant_id: rec.tenant_id,
        role: targetMembership.role,
      };
    } else if (user.status === 'disabled') {
      return null;
    }

    const role = UserRoleSchema.parse(user.role);
    return {
      userId: user.id,
      tenantId: rec.tenant_id,
      email: user.email,
      name: user.name,
      role,
      permissions: ROLE_PERMISSIONS[role],
      csrfToken: this.deriveCsrfToken(tokenHash),
      mfaEnabled: false,
      mustAddTwoStep: Boolean(found.settings?.require_two_step) && !(await this.platform.lookupLogin(user.email))?.mfa_enabled,
      planEnded: planState(termsOf(found.plan)) === 'ended',
    };
  }

  /** A link for choosing a password, for a new person or a forgotten one. The part after # never reaches a server log. */
  async issuePasswordLink(tenantId: string, userId: string, createdBy: string): Promise<{ url: string; expiresAt: Date }> {
    const token = crypto.randomBytes(32).toString('hex');
    const isNew = await this.tenancy.withTenant(tenantId, (tx) => tx.user.count({ where: { id: userId, status: 'invited' } }));
    const expiresAt = new Date(Date.now() + (isNew ? INVITATION_DAYS : PASSWORD_LINK_DAYS) * 86_400_000);
    if (!(await this.platform.issuePasswordLink({ tokenHash: sha256Bytes(token), userId, tenantId, createdBy, expiresAt }))) {
      throw new AppError('INVALID_TRANSITION', 'This person cannot sign in. Turn their account on first.', HttpStatus.CONFLICT);
    }
    return { url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/set-password#${token}`, expiresAt };
  }

  /** For someone who forgot their password. Does nothing for an address that cannot sign in. */
  async emailPasswordLink(email: string): Promise<void> {
    const identity = await this.platform.lookupLogin(email);
    if (!identity || identity.disabled || !this.mail.configured) return;
    // One mail in two minutes, so nobody's mailbox can be filled from the sign-in page.
    const first = await this.redis.getClient().set(`cd:forgot:${identity.user_id}`, '1', 'EX', 120, 'NX');
    if (first !== 'OK') return;
    const link = await this.issuePasswordLink(identity.tenant_id, identity.user_id, identity.user_id);
    await this.mail.newPassword(email, link);
  }

  async checkPasswordLink(token: string) {
    const link = await this.platform.findPasswordLink(sha256Bytes(token));
    if (!link) throw deadLink();
    return this.tenancy.withTenant(link.tenant_id, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: link.user_id }, select: { name: true, role: true, status: true } });
      const invited = user?.status === 'invited';
      const [by] = invited
        ? await tx.$queryRaw<Array<{ name: string }>>`
            SELECT u.name FROM public.audit_events a JOIN public.users u ON u.id::text = a.actor_id::text
            WHERE a.entity = 'user' AND a.action = 'user.invite' AND a.entity_id::text = ${link.user_id}
            ORDER BY a.at DESC LIMIT 1
          `
        : [];
      return { email: link.email, workspace: link.tenant_name, name: user?.name ?? '', role: user?.role ?? null, invited, invitedBy: by?.name ?? null };
    });
  }

  /**
   * Someone invited is signed in at once: they have just shown that the invitation reached them. Whoever forgot
   * a password goes through the sign-in page, where their codes are asked for.
   */
  async usePasswordLink(token: string, password: string, from: { name?: string; ip?: string | null; userAgent?: string | null } = {}) {
    const { email, invited } = await this.checkPasswordLink(token);
    const used = await this.platform.usePasswordLink(sha256Bytes(token), await this.hashPassword(password));
    if (!used) throw deadLink();
    await this.joined(used, from.name, 'auth.password_set');
    const signIn = invited
      ? await this.issueSession({ userId: used.user_id, tenantId: used.tenant_id, mfaEnabled: false, ip: from.ip, userAgent: from.userAgent })
      : null;
    return { email, signIn };
  }

  /** Accepts an invitation with a Google or Microsoft account in place of a password. */
  async joinWithAccount(token: string, account: { provider: string; subject: string; email: string }, from: From & { name?: string }) {
    const used = await this.platform.joinWithSignIn(sha256Bytes(token), account);
    if (!used) throw deadLink();
    await this.joined(used, from.name, 'auth.account_connected', { provider: account.provider, email: account.email });
    return this.issueSession({ userId: used.user_id, tenantId: used.tenant_id, mfaEnabled: false, ip: from.ip, userAgent: from.userAgent });
  }

  private async joined(used: { user_id: string; tenant_id: string }, name: string | undefined, action: string, after?: object): Promise<void> {
    await this.tenancy.withTenant(used.tenant_id, async (tx) => {
      await tx.user.updateMany({
        where: { id: used.user_id, status: 'invited' },
        data: { status: 'active', ...(name ? { name } : {}), updated_at: new Date() },
      });
      await this.audit.log(tx, { tenantId: used.tenant_id, actorType: 'user', actorId: used.user_id, action, entity: 'user', entityId: used.user_id, after });
    });
  }

  /** Ends every session, on this device too, and starts a new one here. */
  async changePassword(session: AuthenticatedSession, current: string, next: string, from: { ip?: string | null; userAgent?: string | null }) {
    await this.confirmPassword(session, current);
    const token = crypto.randomBytes(32).toString('hex');
    const identity = await this.platform.lookupLogin(session.email);
    await this.platform.issuePasswordLink({
      tokenHash: sha256Bytes(token),
      userId: session.userId,
      tenantId: identity!.tenant_id,
      createdBy: session.userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await this.usePasswordLink(token, next);
    return this.issueSession({ userId: session.userId, tenantId: identity!.tenant_id, mfaEnabled: identity!.mfa_enabled, ...from });
  }

  /** Asks for the password again before something that cannot be undone. */
  async confirmPassword(session: AuthenticatedSession, password: string): Promise<void> {
    const identity = await this.platform.lookupLogin(session.email);
    if (identity?.user_id === session.userId && !identity.password_hash) {
      throw new AppError('FORBIDDEN', 'You have no password here yet. Choose one under Your account, then try again.', HttpStatus.FORBIDDEN);
    }
    // Counted apart from signing in, where a stranger can get it wrong in this person's name.
    const triesKey = `cd:login:confirm:${session.userId}`;
    const ok =
      (await this.passwordTries(triesKey)) <= PASSWORD_TRIES &&
      identity?.user_id === session.userId &&
      Boolean(identity.password_hash) &&
      (await argon2.verify(identity.password_hash!, password).catch(() => false));
    if (!ok) throw new AppError('FORBIDDEN', 'That is not your password', HttpStatus.FORBIDDEN);
    await this.redis.getClient().del(triesKey).catch(() => undefined);
  }

  verifyCsrf(session: AuthenticatedSession, headerToken: string | undefined): boolean {
    if (!headerToken) return false;
    return constantTimeEqual(session.csrfToken, headerToken);
  }

  async logout(rawToken: string): Promise<void> {
    if (!rawToken) return;
    await this.platform.revokeSession(sha256Bytes(rawToken));
  }
}

