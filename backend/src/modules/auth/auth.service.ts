import { HttpStatus, Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { Permission, ROLE_PERMISSIONS, UserRole, UserRoleSchema } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual, decryptAesGcm, encryptAesGcm, sha256Bytes, sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

// Pre-computed Argon2id dummy hash so non-existent emails execute constant-time verification (§9.1)
const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQxMjM0NTY3OA$6d5xH8p7d9wE2c5tV2j1m4h8r3v9n0p2s4x6c8v1b3n';

export interface AuthenticatedSession {
  userId: string;
  tenantId: string;
  email: string;
  name: string;
  role: UserRole;
  permissions: readonly Permission[];
  csrfToken: string;
  mfaEnabled: boolean;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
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

  async login(params: {
    email: string;
    password: string;
    ip?: string | null;
    userAgent?: string | null;
    requestId?: string | null;
  }): Promise<
    | { mfaRequired: true; pendingToken: string }
    | { mfaRequired: false; sessionToken: string; csrfToken: string; session: AuthenticatedSession }
  > {
    const identity = await this.platform.lookupLogin(params.email);
    const hashToCheck = identity?.password_hash ?? DUMMY_ARGON2_HASH;

    let passwordValid = false;
    try {
      passwordValid = await argon2.verify(hashToCheck, params.password);
    } catch {
      passwordValid = false;
    }

    if (!identity || identity.disabled || (identity.locked_until && identity.locked_until > new Date())) {
      if (identity && !identity.disabled && !(identity.locked_until && identity.locked_until > new Date())) {
        await this.platform.recordLoginFailure(params.email);
      }
      throw new AppError('UNAUTHENTICATED', 'Invalid email or password', HttpStatus.UNAUTHORIZED);
    }

    if (!identity.password_hash || !passwordValid) {
      await this.platform.recordLoginFailure(params.email);
      throw new AppError('UNAUTHENTICATED', 'Invalid email or password', HttpStatus.UNAUTHORIZED);
    }

    await this.platform.resetLoginFailures(identity.user_id);

    if (identity.mfa_enabled) {
      const pendingToken = crypto.randomBytes(32).toString('hex');
      await this.redis.getClient().set(
        `cd:mfa:${sha256Hex(pendingToken)}`,
        JSON.stringify({ userId: identity.user_id, tenantId: identity.tenant_id, email: params.email }),
        'EX',
        300,
      );
      return { mfaRequired: true, pendingToken };
    }

    return this.issueSession({
      userId: identity.user_id,
      tenantId: identity.tenant_id,
      mfaEnabled: false,
      ip: params.ip,
      userAgent: params.userAgent,
      requestId: params.requestId,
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
    if (!identity || !identity.mfa_secret_enc) {
      throw new AppError('UNAUTHENTICATED', 'Invalid MFA state', HttpStatus.UNAUTHORIZED);
    }

    const cfg = getConfig();
    const secretBase32 = decryptAesGcm(
      identity.mfa_secret_enc,
      cfg.TOKEN_ENCRYPTION_KEY,
      cfg.TOKEN_ENCRYPTION_KEY_PREVIOUS,
    );
    const totp = new OTPAuth.TOTP({
      issuer: 'Counterdesk',
      label: pending.email,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32),
    });

    if (totp.validate({ token: params.code, window: 1 }) === null) {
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

  async setupMfa(userId: string, email: string): Promise<{ secretBase32: string; otpauthUri: string }> {
    const secret = new OTPAuth.Secret({ size: 20 });
    const totp = new OTPAuth.TOTP({
      issuer: 'Counterdesk',
      label: email,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret,
    });
    return {
      secretBase32: secret.base32,
      otpauthUri: totp.toString(),
    };
  }

  async confirmMfa(userId: string, tenantId: string, email: string, secretBase32: string, code: string): Promise<void> {
    const totp = new OTPAuth.TOTP({
      issuer: 'Counterdesk',
      label: email,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secretBase32),
    });
    if (totp.validate({ token: code, window: 1 }) === null) {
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
        action: 'auth.mfa_enabled',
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
      },
    };
  }

  async validateSession(rawToken: string): Promise<AuthenticatedSession | null> {
    if (!rawToken) return null;
    const tokenHash = sha256Bytes(rawToken);
    const rec = await this.platform.findSession(tokenHash);
    if (!rec || rec.revoked_at) return null;

    const now = Date.now();
    if (rec.expires_at.getTime() <= now) return null;
    // 12-hour idle timeout (§9.1)
    if (now - rec.last_seen_at.getTime() > 12 * 60 * 60 * 1000) return null;

    await this.platform.touchSession(tokenHash);

    let user = await this.tenancy.withTenant(rec.tenant_id, async (tx) => {
      return tx.user.findUnique({ where: { id: rec.user_id } });
    });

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
    };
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

