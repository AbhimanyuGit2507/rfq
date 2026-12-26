import { Injectable } from '@nestjs/common';
import { Prisma, type BillingSubscription } from '@prisma/client';
import { PLANS, extraCharge, planLocksAt, planName, planState, type PlanTerms } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { RequeueService } from '../admin/requeue.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';

export type PlanRow = Pick<BillingSubscription, 'units_before' | 'units_before_month' | 'plan' | 'status' | 'included_units' | 'grace_until' | 'current_period_end' | 'monthly_price' | 'reading_factor'>;

/** A workspace nobody has set a plan for: a pilot without an end. */
const NO_PLAN: PlanRow = {
  plan: 'pilot',
  status: 'trialing',
  included_units: PLANS.pilot.requests!,
  grace_until: null,
  current_period_end: null,
  monthly_price: null,
  reading_factor: 1,
  units_before: 0,
  units_before_month: null,
};
/** Kept mail is read in parts, so that it leaves room in the day's reading limit for what comes in now. */
const KEPT_AT_ONCE = 200;

export const termsOf = (row: Pick<PlanRow, 'status' | 'current_period_end' | 'grace_until'>): PlanTerms => ({
  status: row.status,
  endsAt: row.current_period_end,
  graceUntil: row.grace_until,
});

export const planRow = async (tx: TenantTx): Promise<PlanRow> => (await tx.billingSubscription.findFirst()) ?? NO_PLAN;

export const planEnded = async (tx: TenantTx): Promise<boolean> => planState(termsOf(await planRow(tx))) === 'ended';

const thisMonth = () => new Date().toISOString().slice(0, 7);
const lastMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
const requestsRead = async (tx: TenantTx, period?: string): Promise<number> =>
  Number((await tx.usageMeter.aggregate({ where: { metric: 'document_units', period }, _sum: { value: true } }))._sum.value ?? 0);

/** What counts against a monthly plan in one month: not what a pilot read before it. */
const usedIn = async (tx: TenantTx, row: PlanRow, month: string): Promise<number> =>
  Math.max(0, (await requestsRead(tx, month)) - (row.units_before_month === month ? row.units_before : 0));

/** Requests above the plan in the month that is over, for the next bill. Null when there is nothing to bill. */
async function toBill(tx: TenantTx, row: PlanRow) {
  const month = lastMonth();
  // It was still a pilot then, and a pilot pays once.
  if (row.plan === 'pilot' || (row.units_before_month && row.units_before_month > month)) return null;
  const used = await usedIn(tx, row, month);
  const charge = extraCharge(row.plan, used, row.included_units);
  return charge > 0 ? { month, used, extra: used - row.included_units, extraCharge: charge } : null;
}

/** How much of the last 24 hours' reading limit is used, from 0 to 1 and above. It keeps a runaway from costing a fortune. */
export const readingUsed = async (tx: TenantTx, factor: number, limit = getConfig()): Promise<number> =>
  (await usedToday(tx, Prisma.sql`task <> 'assistant'`, limit.LLM_DAILY_CALL_LIMIT, limit.LLM_DAILY_USD_LIMIT)) / factor;

/** The same for questions to the assistant, which leave the reading limit alone. */
export const assistantUsed = async (tx: TenantTx, factor: number, limit = getConfig()): Promise<number> =>
  (await usedToday(tx, Prisma.sql`task = 'assistant'`, limit.ASSISTANT_DAILY_CALL_LIMIT, limit.ASSISTANT_DAILY_USD_LIMIT)) / factor;

async function usedToday(tx: TenantTx, which: Prisma.Sql, calls: number, usd: number): Promise<number> {
  const [used] = await tx.$queryRaw<Array<{ calls: number; usd: number }>>`
    SELECT count(*)::int AS calls, coalesce(sum(cost_usd), 0)::float AS usd
    FROM public.llm_calls WHERE created_at > now() - interval '24 hours' AND ${which}`;
  return Math.max(used!.calls / calls, used!.usd / usd);
}

export async function describePlan(tx: TenantTx, now = new Date()) {
  const row = await planRow(tx);
  const terms = termsOf(row);
  // A pilot holds its requests in all. Every other plan holds them each month.
  const used = row.plan === 'pilot' ? await requestsRead(tx) : await usedIn(tx, row, thisMonth());
  return {
    plan: row.plan,
    name: planName(row.plan),
    status: row.status,
    state: planState(terms, now),
    endsAt: row.current_period_end,
    locksAt: planLocksAt(terms),
    included: row.included_units,
    used,
    extra: Math.max(0, used - row.included_units),
    extraCharge: extraCharge(row.plan, used, row.included_units),
    lastMonth: await toBill(tx, row),
    monthlyPrice: row.monthly_price === null ? null : Number(row.monthly_price),
    readingFactor: row.reading_factor,
  };
}

export interface PlanChange {
  plan?: string;
  status?: string;
  included_units?: number;
  monthly_price?: number | null;
  reading_factor?: number;
  current_period_end?: Date | null;
  grace_until?: Date | null;
  external_customer_id?: string | null;
  external_sub_id?: string | null;
  last_event_at?: Date;
}

@Injectable()
export class PlanService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly requeue: RequeueService,
  ) {}

  async describe(tenantId: string) {
    const { readingFactor: _ours, ...plan } = await this.tenancy.withTenant(tenantId, (tx) => describePlan(tx));
    return { ...plan, support: getConfig().SUPPORT_EMAIL || null };
  }

  /**
   * The one way a plan changes. `decide` sees the row as it is, which nobody else can change meanwhile, and
   * returns null to leave it. A plan that runs again reads the mail that was kept.
   */
  async change(tenantId: string, decide: (now: BillingSubscription) => PlanChange | null): Promise<boolean> {
    const changed = await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.billingSubscription.createMany({
        data: [{ tenant_id: tenantId, plan: NO_PLAN.plan, status: NO_PLAN.status, included_units: NO_PLAN.included_units }],
        skipDuplicates: true,
      });
      await tx.$queryRaw`SELECT 1 FROM public.billing_subscriptions FOR UPDATE`;
      const before = await tx.billingSubscription.findUniqueOrThrow({ where: { tenant_id: tenantId } });
      const change = decide(before);
      if (!change) return false;
      const startsPaying = before.plan === 'pilot' && change.plan && change.plan !== 'pilot';
      const after = await tx.billingSubscription.update({
        where: { tenant_id: tenantId },
        data: { ...change, ...(startsPaying ? { units_before: await requestsRead(tx, thisMonth()), units_before_month: thisMonth() } : {}), updated_at: new Date() },
      });
      if (planState(termsOf(after)) === 'running') {
        // Old news about a plan that runs again would only worry people.
        await tx.notification.updateMany({ where: { kind: { in: ['plan.ending', 'plan.overdue', 'plan.ended'] }, read_at: null }, data: { read_at: new Date() } });
      }
      return true;
    });
    if (changed) await this.readKeptMail(tenantId);
    return changed;
  }

  /** Reads what came in while the plan had ended, a part each hour. Does nothing while it still is. */
  async readKeptMail(tenantId: string): Promise<void> {
    const kept = await this.tenancy.withTenant(tenantId, async (tx) => {
      const waiting = await tx.rfq.findMany({ where: { status: 'failed', failure_code: 'plan.ended' }, select: { id: true }, orderBy: { received_at: 'asc' }, take: KEPT_AT_ONCE });
      if (!waiting.length || (await planEnded(tx))) return [];
      return (await readingUsed(tx, (await planRow(tx)).reading_factor)) < 0.5 ? waiting : [];
    });
    for (const { id } of kept) {
      await this.requeue.retry({ tenantId, userId: null }, id).catch((err: unknown) =>
        logJson('error', 'A kept email was not read again', { tenantId, rfqId: id, err: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /** The name of the plan also decides whether the workspace counts as a pilot. */
  async setPlanName(tenantId: string, plan: string): Promise<void> {
    await this.platform.setTenantPlan(tenantId, plan);
  }
}
