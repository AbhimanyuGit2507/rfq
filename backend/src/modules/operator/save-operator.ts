import crypto from 'node:crypto';
import argon2 from 'argon2';
import * as OTPAuth from 'otpauth';
import { getConfig } from '../../common/config.js';
import { encryptAesGcm } from '../../common/crypto.js';
import { totpFor } from '../auth/auth.service.js';
import type { PlatformService } from '../platform/platform.service.js';

/** Adds someone who may run Counterdesk, or gives them a new password and new codes. Both are shown once, here. */
export async function saveOperator(platform: PlatformService, p: { email: string; name: string }): Promise<{ password: string; secret: string; uri: string }> {
  const password = crypto.randomBytes(18).toString('base64url');
  const secret = new OTPAuth.Secret({ size: 20 });
  await platform.saveOperator({
    id: crypto.randomUUID(),
    email: p.email,
    name: p.name,
    passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
    mfaSecretEnc: encryptAesGcm(secret.base32, getConfig().TOKEN_ENCRYPTION_KEY),
  });
  return { password, secret: secret.base32, uri: totpFor(`${p.email} (super admin)`, secret).toString() };
}
