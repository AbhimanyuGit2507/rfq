import { isSetupStep, PAST_QUOTES } from '@cd/contracts';
import type { TenantTx } from '../tenancy/tenancy.service.js';
import type { PlatformWorkspace } from '../platform/platform.service.js';
import { setupSteps } from '../admin/setup-steps.js';
import { describePlan } from '../billing/plan.service.js';
import { HELD, HELD_BACK } from '../understanding/final-error.js';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
/** Requests that failed, and that running them again may help. */
export const FAILED = { status: 'failed', OR: [{ failure_code: null }, { failure_code: { notIn: [...HELD, HELD_BACK] } }] };

export type WorkspaceState = Awaited<ReturnType<typeof workspaceState>>;

/** How a workspace is doing. Counts and dates only: nothing of what it quotes, to whom or for how much. */
export async function workspaceState(tx: TenantTx, w: PlatformWorkspace) {
  const [plan, steps, people, joined, active, mail, failed, kept, strangers, ai] = [
    await describePlan(tx),
    await setupSteps(tx),
    await tx.user.count({ where: { status: { not: 'disabled' } } }),
    await tx.user.count({ where: { status: 'active' } }),
    await tx.user.aggregate({ _max: { last_active_at: true } }),
    await tx.mailbox.aggregate({ where: { kind: { not: 'upload' } }, _max: { last_message_at: true } }),
    await tx.rfq.count({ where: { ...FAILED, received_at: { gt: daysAgo(7) } } }),
    await tx.rfq.count({ where: { status: 'failed', failure_code: { in: [...HELD] } } }),
    await tx.rfq.count({ where: { status: 'failed', failure_code: HELD_BACK, received_at: { gt: daysAgo(30) } } }),
    await tx.llmCall.aggregate({ where: { created_at: { gt: daysAgo(30) } }, _sum: { cost_usd: true } }),
  ];
  const toDo = steps.filter((s) => isSetupStep(s.id));
  const learning = await tx.learningState.findFirst({ select: { past_lines: true, setup_asked_at: true } });
  const { name: planName, ...terms } = plan;
  return {
    id: w.id,
    name: w.name,
    createdAt: w.created_at,
    suspended: w.status === 'suspended',
    deleteAfter: w.delete_after,
    planName,
    ...terms,
    people,
    joined,
    lastActiveAt: active._max.last_active_at,
    lastMailAt: mail._max.last_message_at,
    failed,
    kept,
    strangers,
    aiCost30Days: Number(ai._sum.cost_usd ?? 0),
    setupDone: toDo.filter((s) => s.done || s.skipped).length,
    setupTotal: toDo.length,
    pastLines: learning?.past_lines ?? PAST_QUOTES.included,
    pastSetupAskedAt: learning?.setup_asked_at ?? null,
  };
}

/** More about one workspace, for the page of that customer. */
export async function workspaceDetail(tx: TenantTx) {
  const settings = await tx.tenantSettings.findFirst({ select: { vertical_pack: true, timezone: true } });
  const meters = await tx.usageMeter.findMany({ where: { metric: 'document_units' }, orderBy: { period: 'desc' }, take: 12 });
  const people = await tx.user.findMany({
    where: { status: { not: 'disabled' } },
    select: { id: true, name: true, email: true, role: true, status: true, last_active_at: true },
    orderBy: { created_at: 'asc' },
    take: 200,
  });
  const erp = await tx.erpConnection.findMany({ select: { provider: true, status: true, last_health_at: true } });
  const mailboxes = await tx.mailbox.findMany({ where: { kind: { not: 'upload' } }, select: { display_address: true, intake_address: true, status: true, last_message_at: true } });
  const failed = await tx.rfq.findMany({ where: FAILED, select: { id: true, failure_code: true, updated_at: true }, orderBy: { updated_at: 'desc' }, take: 50 });
  const sub = await tx.billingSubscription.findFirst({ select: { external_customer_id: true } });
  return {
    products: settings?.vertical_pack ?? null,
    timezone: settings?.timezone ?? null,
    billingCustomer: sub?.external_customer_id ?? null,
    setup: await setupSteps(tx),
    months: meters.map((m) => ({ month: m.period, requests: Number(m.value) })).reverse(),
    people: people.map(({ last_active_at, ...p }) => ({ ...p, lastActiveAt: last_active_at })),
    erp: erp.map((e) => ({ provider: e.provider, status: e.status, checkedAt: e.last_health_at })),
    mailboxes: mailboxes.map((m) => ({ address: m.display_address, intake: m.intake_address, status: m.status, lastMessageAt: m.last_message_at })),
    failedWork: failed.map((f) => ({ id: f.id, stage: f.failure_code?.replace(/\.failed$/, '') ?? '', at: f.updated_at })),
  };
}

export interface Attention {
  workspaceId: string;
  workspace: string;
  kind: 'ended' | 'overdue' | 'ending' | 'deleting' | 'failed' | 'near_limit' | 'to_bill' | 'wants_setup' | 'no_mail' | 'not_joined' | 'quiet';
  count?: number;
  at?: Date | null;
}

/** What somebody should do something about, most pressing first. */
export function attentionFor(w: WorkspaceState, now = Date.now()): Attention[] {
  const older = (d: Date | null, days: number) => (d ? now - d.getTime() > days * 86_400_000 : true);
  const say = (kind: Attention['kind'], more: Pick<Attention, 'count' | 'at'> = {}): Attention => ({ workspaceId: w.id, workspace: w.name, kind, ...more });
  if (w.suspended) return w.deleteAfter ? [say('deleting', { at: w.deleteAfter })] : [];
  const out: Attention[] = [];
  if (w.deleteAfter) out.push(say('deleting', { at: w.deleteAfter }));
  if (w.state === 'overdue') out.push(say('overdue', { at: w.locksAt }));
  if (w.state === 'ended') out.push(say('ended', { at: w.locksAt }));
  if (w.state === 'ending') out.push(say('ending', { at: w.endsAt }));
  if (w.lastMonth) out.push(say('to_bill', { count: w.lastMonth.extraCharge }));
  if (w.pastSetupAskedAt) out.push(say('wants_setup', { at: w.pastSetupAskedAt }));
  if (w.state === 'ended') return out;
  if (w.failed > 0) out.push(say('failed', { count: w.failed }));
  if (w.used >= w.included * 0.8) out.push(say('near_limit', { count: w.used }));
  if (w.joined === 0) {
    if (older(w.createdAt, 3)) out.push(say('not_joined', { at: w.createdAt }));
  } else if (!w.lastMailAt) {
    if (older(w.createdAt, 3)) out.push(say('no_mail', { at: w.createdAt }));
  } else if (older(w.lastActiveAt, 7)) out.push(say('quiet', { at: w.lastActiveAt }));
  return out;
}
export const ATTENTION_ORDER: Attention['kind'][] = ['overdue', 'ended', 'ending', 'to_bill', 'wants_setup', 'failed', 'near_limit', 'not_joined', 'no_mail', 'quiet', 'deleting'];
