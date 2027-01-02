import type { TenantTx } from '../tenancy/tenancy.service.js';

/**
 * Keeps a request to this transaction and says which stage it is at. A job whose worker went quiet is
 * given out again while the first run may still be working, so each looks once more before it saves.
 */
export async function lockRfqStage(tx: TenantTx, rfqId: string): Promise<string | null> {
  const [row] = await tx.$queryRaw<Array<{ stage: string }>>`SELECT stage FROM public.rfqs WHERE id = ${rfqId}::uuid FOR UPDATE`;
  return row?.stage ?? null;
}
