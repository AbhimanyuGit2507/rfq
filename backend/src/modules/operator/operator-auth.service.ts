import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import argon2 from 'argon2';
import * as OTPAuth from 'otpauth';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual, decryptAesGcm, sha256Bytes } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { DUMMY_ARGON2_HASH, totpFor } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

export interface Operator {
  id: string;
  name: string;
  email: string;
  csrfToken: string;
}

export const OPERATOR_SESSION_HOURS = 12;
const IDLE_MINUTES = 120;
const HEX64 = /^[0-9a-f]{64}$/;

/** The people who run Counterdesk. They are not users of any workspace, and always need a code. */
@Injectable()
export class OperatorAuthService {
  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
  ) {}

  async login(p: { email: string; password: string; code: string; ip: string | null }): Promise<{ token: string; operator: Operator }> {
    const found = await this.platform.lookupOperator(p.email);
    // The same work and the same answer whatever was wrong, so trying tells nobody anything.
    const password = await argon2.verify(found?.password_hash ?? DUMMY_ARGON2_HASH, p.password).catch(() => false);
    const ok = Boolean(found) && !found!.locked && password && (await this.takeCode(found!, p.email, p.code));
    // Only wrong codes count. Wrong passwords would let anybody who knows the address keep the operator out.
    if (found && !found.locked && password) await this.platform.recordOperatorLogin(found.id, ok);
    if (!ok) throw new AppError('UNAUTHENTICATED', 'The email, password or code is wrong. After ten wrong codes, wait 15 minutes.', HttpStatus.UNAUTHORIZED);

    const token = crypto.randomBytes(32).toString('hex');
    await this.platform.createOperatorSession(sha256Bytes(token), found!.id, new Date(Date.now() + OPERATOR_SESSION_HOURS * 3_600_000));
    await this.platform.logOperatorEvent({ operatorId: found!.id, action: 'login', ip: p.ip });
    return { token, operator: { id: found!.id, name: found!.name, email: p.email.trim().toLowerCase(), csrfToken: this.csrfFor(token) } };
  }

  async session(token: string): Promise<Operator | null> {
    if (!HEX64.test(token)) return null;
    const who = await this.platform.useOperatorSession(sha256Bytes(token), IDLE_MINUTES);
    return who && { ...who, csrfToken: this.csrfFor(token) };
  }

  async logout(token: string): Promise<void> {
    await this.platform.endOperatorSession(sha256Bytes(token));
  }

  csrfOk(operator: Operator, given: unknown): boolean {
    return typeof given === 'string' && constantTimeEqual(given, operator.csrfToken);
  }

  private csrfFor(token: string): string {
    return crypto.createHmac('sha256', getConfig().SESSION_SECRET).update(`operator:${token}`).digest('hex');
  }

  /** A code works once. */
  private async takeCode(op: { id: string; mfa_secret_enc: Buffer }, email: string, code: string): Promise<boolean> {
    const cfg = getConfig();
    const secret = decryptAesGcm(op.mfa_secret_enc, cfg.TOKEN_ENCRYPTION_KEY, cfg.TOKEN_ENCRYPTION_KEY_PREVIOUS);
    if (totpFor(email, OTPAuth.Secret.fromBase32(secret)).validate({ token: code, window: 1 }) === null) return false;
    return (await this.redis.getClient().set(`cd:operator:used:${op.id}:${code}`, '1', 'EX', 120, 'NX')) === 'OK';
  }
}
