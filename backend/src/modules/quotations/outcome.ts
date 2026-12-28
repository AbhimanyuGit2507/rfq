import { HttpStatus } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import type { AuditService } from '../audit/audit.service.js';
import type { TenantTx } from '../tenancy/tenancy.service.js';

/** Notes that a quote was won or lost. Nobody is reminded of it any more. */
export async function setOutcome(
  tx: TenantTx,
  audit: AuditService,
  by: { tenantId: string; userId: string },
  quotationId: string,
  outcome: 'won' | 'lost',
  reason: string | null,
) {
  const before = await tx.quotation.findUnique({ where: { id: quotationId }, select: { outcome: true } });
  if (!before) throw new AppError('NOT_FOUND', 'Quote not found', HttpStatus.NOT_FOUND);
  const updated = await tx.quotation.update({ where: { id: quotationId }, data: { outcome, outcome_reason: reason, outcome_at: new Date() } });
  await tx.followup.updateMany({
    where: { quotation_id: quotationId, status: { in: ['scheduled', 'drafted'] } },
    data: { status: 'cancelled', cancelled_reason: `outcome_${outcome}` },
  });
  await audit.log(tx, {
    tenantId: by.tenantId, actorType: 'user', actorId: by.userId, action: 'quote.outcome', entity: 'quotation', entityId: quotationId, before, after: { outcome, reason },
  });
  return updated;
}
