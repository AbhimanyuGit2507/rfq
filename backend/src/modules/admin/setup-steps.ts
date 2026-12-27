import { isOptionalStep } from '@cd/contracts';
import type { TenantTx } from '../tenancy/tenancy.service.js';
import { IS_EXAMPLE, type Onboarding, SAMPLE } from '../workspace/example.js';

/** Which of the first steps are done, worked out from what is there, so nothing has to be ticked by hand. The example counts for none. */
export async function setupSteps(tx: TenantTx): Promise<Array<{ id: string; done: boolean; skipped: boolean }>> {
  const [settings, items, customers, heard, users, requests, sent, floor] = await Promise.all([
    tx.tenantSettings.findFirst(),
    tx.catalogItem.count({ where: { NOT: { erp_item_id: { startsWith: SAMPLE } } } }),
    tx.customer.count({ where: { NOT: { erp_customer_id: { startsWith: SAMPLE } } } }),
    tx.mailbox.count({ where: { kind: { not: 'upload' }, last_message_at: { not: null } } }),
    tx.user.count({ where: { status: { not: 'disabled' } } }),
    tx.rfq.count({ where: { NOT: IS_EXAMPLE } }),
    // Sent from here, or by the rep's own mail with a link the buyer has answered.
    tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM public.quote_versions v
      JOIN public.quotations q ON q.id = v.quotation_id LEFT JOIN public.customers c ON c.id = q.customer_id
      WHERE (v.sent_at IS NOT NULL OR EXISTS (SELECT 1 FROM public.buyer_responses r WHERE r.quotation_id = v.quotation_id AND r.version = v.version))
        AND coalesce(c.erp_customer_id, '') NOT LIKE ${`${SAMPLE}%`}`.then(([row]) => row!.n),
    tx.threshold.count({ where: { key: { in: ['margin.floor', 'approval.total'] } } }),
  ]);
  const branding = (settings?.branding ?? {}) as Record<string, string | null>;
  const skipped = ((settings?.onboarding ?? {}) as Onboarding).skipped ?? [];
  const steps = [
    { id: 'company', done: Boolean(branding.address) },
    { id: 'catalog', done: items > 0 },
    { id: 'request', done: requests > 0 },
    { id: 'customers', done: customers > 0 },
    { id: 'margin', done: floor > 0 },
    { id: 'team', done: users > 1 },
    // An address is there from the start. What counts is that a buyer's email has come through it.
    { id: 'email', done: heard > 0 },
    { id: 'quote', done: sent > 0 },
  ];
  return steps.map((s) => ({ ...s, skipped: !s.done && isOptionalStep(s.id) && skipped.includes(s.id) }));
}
