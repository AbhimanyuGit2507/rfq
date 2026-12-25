import type { TenantTx } from '../tenancy/tenancy.service.js';
import { namesOf } from '../workspace/ownership.js';

interface QuoteRef {
  id: string;
  quote_number: string;
  rfq_id: string | null;
}

/** Everyone who may approve, except the person asking. */
export async function tellApprovers(tx: TenantTx, p: { tenantId: string; quotation: QuoteRef; byUserId: string }): Promise<void> {
  const approvers = await tx.user.findMany({
    where: { status: 'active', role: { in: ['manager', 'admin'] }, id: { not: p.byUserId } },
    select: { id: true },
  });
  const by = (await namesOf(tx, [p.byUserId])).get(p.byUserId) ?? 'A colleague';
  await tx.notification.createMany({
    data: approvers.map((a) => ({
      tenant_id: p.tenantId,
      user_id: a.id,
      kind: 'approval.needed',
      payload: { quotationId: p.quotation.id, quoteNumber: p.quotation.quote_number, rfqId: p.quotation.rfq_id, by },
    })),
  });
}

/** Once it is decided or taken back, nobody has to look any more. */
export async function approvalSettled(tx: TenantTx, quotationId: string): Promise<void> {
  await tx.notification.updateMany({
    where: { kind: 'approval.needed', read_at: null, payload: { path: ['quotationId'], equals: quotationId } },
    data: { read_at: new Date() },
  });
}

export async function tellSubmitter(
  tx: TenantTx,
  p: { tenantId: string; quotation: QuoteRef; submitterId: string | null; byUserId: string; kind: 'quote.approved' | 'quote.sent_back'; note: string | null },
): Promise<void> {
  if (!p.submitterId || p.submitterId === p.byUserId) return;
  const by = (await namesOf(tx, [p.byUserId])).get(p.byUserId) ?? 'A manager';
  await tx.notification.create({
    data: {
      tenant_id: p.tenantId,
      user_id: p.submitterId,
      kind: p.kind,
      payload: { quotationId: p.quotation.id, quoteNumber: p.quotation.quote_number, rfqId: p.quotation.rfq_id, by, note: p.note },
    },
  });
}
