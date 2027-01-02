import { SETUP_WORDS, type SetupStepId, SKIPPABLE_STEPS } from '@cd/contracts';
import type { TenantTx } from '../tenancy/tenancy.service.js';
import { IS_EXAMPLE, type Onboarding, SAMPLE } from '../workspace/example.js';

/** Which steps of the setup are done, worked out from what is there, so nothing has to be ticked by hand. The example counts for none. */
export async function setupSteps(tx: TenantTx): Promise<Array<{ id: SetupStepId; done: boolean; skipped: boolean }>> {
  const [settings, items, customers, heard, users, requests, floor] = await Promise.all([
    tx.tenantSettings.findFirst(),
    tx.catalogItem.count({ where: { NOT: { erp_item_id: { startsWith: SAMPLE } } } }),
    tx.customer.count({ where: { NOT: { erp_customer_id: { startsWith: SAMPLE } } } }),
    tx.mailbox.count({ where: { kind: { not: 'upload' }, last_message_at: { not: null } } }),
    tx.user.count({ where: { status: { not: 'disabled' } } }),
    tx.rfq.count({ where: { NOT: IS_EXAMPLE } }),
    tx.threshold.count({ where: { key: { in: ['margin.floor', 'approval.total'] } } }),
  ]);
  const branding = (settings?.branding ?? {}) as Record<string, string | null>;
  const skipped = ((settings?.onboarding ?? {}) as Onboarding).skipped ?? [];
  const done: Record<SetupStepId, boolean> = {
    catalog: items > 0,
    request: requests > 0,
    // What counts is that a buyer's email has come through the address, not that there is one.
    email: heard > 0,
    company: Boolean(branding.address),
    team: users > 1,
    customers: customers > 0,
    margin: floor > 0,
  };
  return (Object.keys(SETUP_WORDS) as SetupStepId[]).map((id) => ({ id, done: done[id], skipped: !done[id] && (SKIPPABLE_STEPS as readonly string[]).includes(id) && skipped.includes(id) }));
}
