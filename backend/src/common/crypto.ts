import crypto from 'node:crypto';

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function sha256Bytes(input: string | Buffer): Buffer {
  return crypto.createHash('sha256').update(input).digest();
}

export function encryptAesGcm(
  plaintext: string | Buffer,
  keyHex: string,
  keyId = 'k1',
): Buffer {
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('Encryption key must be 32 bytes (64 hex chars)');
  }
  const iv = crypto.randomBytes(12); // 96-bit random IV (§27.2)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = JSON.stringify({
    k: keyId,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  });
  return Buffer.from(payload, 'utf8');
}

export function decryptAesGcm(
  blob: Buffer | Uint8Array,
  currentKeyHex: string,
  previousKeyHex?: string,
): string {
  const parsed = JSON.parse(Buffer.from(blob).toString('utf8')) as {
    k: string;
    iv: string;
    tag: string;
    ct: string;
  };
  const candidates = [currentKeyHex, previousKeyHex].filter(
    (k): k is string => Boolean(k && k.length === 64),
  );
  let lastErr: unknown;
  for (const hex of candidates) {
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        Buffer.from(hex, 'hex'),
        Buffer.from(parsed.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      const pt = Buffer.concat([
        decipher.update(Buffer.from(parsed.ct, 'base64')),
        decipher.final(),
      ]);
      return pt.toString('utf8');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Decryption failed');
}

