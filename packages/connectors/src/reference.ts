import { createHash } from 'node:crypto';

/** QuickBooks Desktop stores at most 11 characters in RefNumber. */
export const ERP_REFERENCE_MAX_LENGTH = 11;

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** `prefix` followed by 50 bits of the SHA-256 of `input`. */
function hashedReference(prefix: string, input: string): string {
  const digest = createHash('sha256').update(input).digest();
  let bits = 0n;
  for (let i = 0; i < 8; i += 1) bits = (bits << 8n) | BigInt(digest[i]!);
  let out = '';
  for (let i = 0; i < ERP_REFERENCE_MAX_LENGTH - 1; i += 1) {
    out += ALPHABET[Number(bits & 31n)]!;
    bits >>= 5n;
  }
  return prefix + out;
}

/**
 * The document number used in the ERP for one version of a quote. Writing and
 * looking up must both use this function.
 *
 * `Q-2026-000123` version 2 becomes `Q26000123-2`. Numbers that do not fit that
 * shape (long prefixes, more than 999999 quotes, more than 35 versions) become
 * `X` plus a hash. A hashed reference has no dash, so the two never overlap.
 */
export function buildErpReference(quoteNumber: string, version: number): string {
  const m = /^([A-Z])-20(\d{2})-(\d{6})$/.exec(quoteNumber);
  if (m && Number.isInteger(version) && version >= 1 && version <= 35) {
    return `${m[1]}${m[2]}${m[3]}-${version.toString(36).toUpperCase()}`;
  }
  return hashedReference('X', `quote|${quoteNumber}|${version}`);
}

/** The document number for a sales order written from a purchase order. */
export function buildOrderErpReference(orderId: string): string {
  return hashedReference('P', `order|${orderId.toLowerCase()}`);
}

/** A valid GUID that is the same every time for the same key. */
export function idempotencyGuid(key: string): string {
  const b = createHash('sha256').update(`erp-write|${key}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
