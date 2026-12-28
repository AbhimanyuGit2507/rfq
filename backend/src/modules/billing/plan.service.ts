import { Injectable } from '@nestjs/common';
import { Prisma, type BillingSubscription } from '@prisma/client';
import { PLANS, extraCharge, planLocksAt, planName, planState, type PlanTerms } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { DEAREST } from '../llm/model-routing.js';
import { totalLimitReached } from '../llm/spending.js';
import { RedisService } from '../redis/redis.service.js';
import { RequeueService } from '../admin/requeue.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { HELD } from '../understanding/final-error.js';

export type PlanRow = Pick<BillingSubscription, 'units_before' | 'units_before_month' | 'plan_before' | 'included_before' | 'plan_before_month' | 'plan' | 'status' | 'included_units' | 'grace_until' | 'current_period_end' | 'monthly_price' | 'reading_factor'>;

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
  plan_before: null,
  included_before: null,
  plan_before_month: null,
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
  // A plan that was changed this month did not hold for the month before.
  const changed = row.plan_before_month === thisMonth() && row.plan_before !== null && row.included_before !== null;
  const [plan, included] = changed ? [row.plan_before!, row.included_before!] : [row.plan, row.included_units];
  const charge = extraCharge(plan, used, included);
  return charge > 0 ? { month, used, extra: used - included, extraCharge: charge } : null;
}

/** How much of the last 24 hours' reading limit is used, from 0 to 1 and above. It keeps a runaway from costing a fortune. */
export const readingUsed = async (tx: TenantTx, factor: number, limit = getConfig()): Promise<number> =>
  (await usedToday(tx, Prisma.sql`task <> 'assistant'`, limit.LLM_DAILY_CALL_LIMIT, limit.LLM_DAILY_USD_LIMIT)) / factor;

/** The same for questions to the assistant, which leave the reading limit alone. */
export const assistantUsed = async (tx: TenantTx, factor: number, limit = getConfig()): Promise<number> =>
  (await usedToday(tx, Prisma.sql`task = 'assistant'`, limit.ASSISTANT_DAILY_CALL_LIMIT, limit.ASSISTANT_DAILY_USD_LIMIT)) / factor;

async function usedToday(tx: TenantTx, which: Prisma.Sql, calls: number, usd: number): Promise<number> {
  const [used] = await tx.$queryRaw<Array<{ calls: number; usd: number }>>`
    SELECT count(*)::int AS calls,
      coalesce(sum(coalesce(cost_usd, (coalesce(input_tokens, 0) * ${DEAREST.input}::numeric + coalesce(output_tokens, 0) * ${DEAREST.output}::numeric) / 1000000)), 0)::float AS usd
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
    private readonly redis: RedisService,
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
      const isOther = (change.plan ?? before.plan) !== before.plan || (change.included_units ?? before.included_units) !== before.included_units;
      const isFirst = before.plan_before_month !== thisMonth();
      const after = await tx.billingSubscription.update({
        where: { tenant_id: tenantId },
        data: { ...change, ...(startsPaying ? { units_before: await requestsRead(tx, thisMonth()), units_before_month: thisMonth() } : {}),
          // The first change of a month is the one that ends the plan of the month before.
          ...(isOther && isFirst ? { plan_before: before.plan, included_before: before.included_units, plan_before_month: thisMonth() } : {}),
          updated_at: new Date() },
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

  /** Reads what came in while the plan had ended or the day's limit was used up, a part each hour. Does nothing while that lasts. */
  async readKeptMail(tenantId: string): Promise<void> {
    if (await totalLimitReached(this.redis)) return;
    const kept = await this.tenancy.withTenant(tenantId, async (tx) => {
      const waiting = await tx.rfq.findMany({ where: { status: 'failed', failure_code: { in: [...HELD] } }, select: { id: true, failure_code: true }, orderBy: { received_at: 'asc' }, take: KEPT_AT_ONCE });
      if (!waiting.length || (await planEnded(tx))) return [];
      const used = await readingUsed(tx, (await planRow(tx)).reading_factor);
      if (used < 0.5) return waiting;
      // What the limit held back came in today, so it goes on as soon as there is some room.
      return used < 0.9 ? waiting.filter((w) => w.failure_code === 'limit.reached').slice(0, KEPT_AT_ONCE / 10) : [];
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
