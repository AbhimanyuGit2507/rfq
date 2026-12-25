import type { TenantTx } from '../tenancy/tenancy.service.js';

/** Which of the first steps are done, worked out from what is there, so nothing has to be ticked by hand. */
export async function setupSteps(tx: TenantTx): Promise<Array<{ id: string; done: boolean }>> {
  const [settings, items, customers, heard, users, requests, sent, floor] = await Promise.all([
    tx.tenantSettings.findFirst(),
    tx.catalogItem.count(),
    tx.customer.count(),
    tx.mailbox.count({ where: { kind: { not: 'upload' }, last_message_at: { not: null } } }),
    tx.user.count({ where: { status: { not: 'disabled' } } }),
    tx.rfq.count(),
    // Sent from here, or by the rep's own mail with a link the buyer has answered.
    Promise.all([tx.quoteVersion.count({ where: { sent_at: { not: null } } }), tx.buyerResponse.count()]).then(([a, b]) => a + b),
    tx.threshold.count({ where: { key: { in: ['margin.floor', 'approval.total'] } } }),
  ]);
  const branding = (settings?.branding ?? {}) as Record<string, string | null>;
  return [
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
}
