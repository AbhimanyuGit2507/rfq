import crypto from 'node:crypto';
import { sha256Hex } from '../../common/crypto.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';

export const BUYER_LINK_DAYS = 14;

/** A new private address for this version of a quote. Only the hash is stored. */
export async function mintBuyerLink(tx: TenantTx, tenantId: string, quotationId: string, version: number) {
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + BUYER_LINK_DAYS * 86_400_000);
  const id = crypto.randomUUID();
  await tx.buyerQuoteLink.create({
    data: { id, tenant_id: tenantId, quotation_id: quotationId, version, token_hash: sha256Hex(token), expires_at: expiresAt },
  });
  return { id, token, expiresAt };
}
