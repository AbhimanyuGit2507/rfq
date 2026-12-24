import type { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS } from './pipeline.constants.js';

/** How many requests of each kind of work one worker has in hand at a time. Reading mostly waits for the model. */
export const AT_ONCE = { READ: 20, MATCH: 12, QUICK: 4 } as const;

const MAX_PRIORITY = 2_000_000;

/**
 * Options for a pipeline job. Everybody's mail goes through the same queues, so a job waits behind as
 * many others as its distributor has older requests unfinished: a pile of theirs does not hold up a
 * single email of somebody else, and their oldest request is finished before newer ones are started.
 */
export async function inTurn(tenancy: TenancyService, tenantId: string, jobId: string, of: { rfqId: string } | { messageId: string }) {
  const [row] = await tenancy.withTenant(tenantId, (tx) => tx.$queryRaw<Array<{ older: number }>>`
    WITH mine AS (
      SELECT received_at AS at FROM public.messages WHERE tenant_id = ${tenantId}::uuid AND id = COALESCE(
        ${'messageId' in of ? of.messageId : null}::uuid,
        (SELECT message_id FROM public.rfqs WHERE tenant_id = ${tenantId}::uuid AND id = ${'rfqId' in of ? of.rfqId : null}::uuid))
    )
    SELECT count(*)::int AS older FROM mine, public.messages m
    WHERE m.tenant_id = ${tenantId}::uuid AND m.received_at > mine.at - interval '1 day' AND m.received_at < mine.at
      AND (EXISTS (SELECT 1 FROM public.rfqs r WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id
                     AND r.status IN ('received', 'parsing', 'extracted', 'matched'))
        OR (m.received_at > now() - interval '1 hour'
          AND NOT EXISTS (SELECT 1 FROM public.rfqs r WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id)))
  `);
  return { ...DEFAULT_JOB_OPTS, jobId, priority: Math.min(1 + (row?.older ?? 0), MAX_PRIORITY) };
}
