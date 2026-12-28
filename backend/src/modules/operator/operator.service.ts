import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { PAST_QUOTES, type PlanId } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { PeopleService } from '../admin/people.service.js';
import { RequeueService } from '../admin/requeue.service.js';
import { PlanService } from '../billing/plan.service.js';
import { LearningService } from '../learning/learning.service.js';
import { HealthService } from '../health/health.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService, type PlatformWorkspace } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { RecoveryService } from '../admin/recovery.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import { type NewWorkspace, provisionWorkspace } from '../workspace/provision.js';
import type { Operator } from './operator-auth.service.js';
import { ATTENTION_ORDER, attentionFor, FAILED, workspaceDetail, workspaceState, type WorkspaceState } from './workspace-state.js';

/** Workspaces looked at side by side, so the page does not use up the connections customers need. */
const AT_ONCE = 4;
/** Longer than a customer's own week: here it is somebody else who asks for it. */
const DELETION_WAIT_DAYS = 30;

export interface PlanInput {
  plan: PlanId;
  monthlyPrice: number | null;
  included: number;
  endsAt: Date | null;
  /** Runs to its end date and is not renewed. */
  cancelled: boolean;
  billingCustomer: string | null;
  readingFactor: number;
}

async function eachOf<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]!);
      }
    }),
  );
  return out;
}

const badName = () => new AppError('VALIDATION_FAILED', 'That is not the name of this workspace', HttpStatus.BAD_REQUEST);

const dayOf = (d: Date | null): string | undefined => d?.toISOString().slice(0, 10);

/** Running Counterdesk itself: who is a customer, on which plan, and whether it works for them. */
@Injectable()
export class OperatorService {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly plans: PlanService,
    private readonly people: PeopleService,
    private readonly requeue: RequeueService,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
    private readonly reader: SidecarClient,
    private readonly mail: SystemMailService,
    private readonly health: HealthService,
    private readonly module: ModuleRef,
    private readonly recovery: RecoveryService,
    private readonly learning: LearningService,
    @InjectQueue(QUEUES.INTAKE) intake: Queue,
    @InjectQueue(QUEUES.UNDERSTAND) understand: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) customers: Queue,
    @InjectQueue(QUEUES.MATCH) match: Queue,
    @InjectQueue(QUEUES.PRICE) price: Queue,
    @InjectQueue(QUEUES.RULES) rules: Queue,
    @InjectQueue(QUEUES.NOTIFY) notify: Queue,
    @InjectQueue(QUEUES.ORDERS) orders: Queue,
    @InjectQueue(QUEUES.ERP_SYNC) erpSync: Queue,
    @InjectQueue(QUEUES.EXPORT) exports: Queue,
    @InjectQueue(QUEUES.MAINTENANCE) maintenance: Queue,
  ) {
    this.queues = [intake, understand, customers, match, price, rules, notify, orders, erpSync, exports, maintenance];
  }
  private readonly queues: Queue[];

  async overview() {
    const [workspaces, pilots] = await Promise.all([this.states(), this.platform.listPilotRequests()]);
    const live = workspaces.filter((w) => !w.suspended && w.state !== 'ended');
    const paying = live.filter((w) => w.plan !== 'pilot');
    const attention = live
      .concat(workspaces.filter((w) => !live.includes(w)))
      .flatMap((w) => attentionFor(w))
      .sort((a, b) => ATTENTION_ORDER.indexOf(a.kind) - ATTENTION_ORDER.indexOf(b.kind));
    return {
      totals: {
        monthly: paying.reduce((sum, w) => sum + (w.monthlyPrice ?? 0), 0),
        paying: paying.length,
        pilots: live.length - paying.length,
        aiCost30Days: workspaces.reduce((sum, w) => sum + w.aiCost30Days, 0),
        newRequests: pilots.filter((p) => p.status === 'new').length,
      },
      attention,
      unknownMail: await this.platform.listUnknownMail(),
      workspaces,
    };
  }

  async workspace(id: string) {
    const w = await this.find(id);
    const [more, activity] = await Promise.all([
      this.tenancy.withTenant(id, async (tx) => ({ ...(await workspaceState(tx, w)), ...(await workspaceDetail(tx)) })),
      this.platform.listOperatorEvents(id, 50),
    ]);
    return { ...more, note: w.operator_note, activity };
  }

  async create(by: Operator, p: NewWorkspace & { plan: PlanId; pilotRequestId?: string }) {
    const made = await provisionWorkspace({ get: (token: never) => this.module.get(token, { strict: false }) }, p);
    if (p.pilotRequestId) await this.platform.updatePilotRequest(p.pilotRequestId, 'customer', made.tenantId);
    await this.log(by, 'workspace.created', made.tenantId, { plan: p.plan });
    return {
      id: made.tenantId,
      intakeAddress: made.intakeAddress,
      emailed: made.emailed,
      // Only when this server has no mail, so that somebody can pass it on.
      ...(this.mail.configured ? {} : { passwordLink: made.passwordLink, linkExpiresAt: made.linkExpiresAt }),
    };
  }

  async setPlan(by: Operator, id: string, p: PlanInput): Promise<void> {
    await this.find(id);
    if (!(await this.platform.setBillingCustomer(id, p.billingCustomer))) {
      throw new AppError('INVALID_TRANSITION', 'That Stripe customer already pays for another workspace', HttpStatus.CONFLICT);
    }
    let before = {};
    await this.plans.change(id, (now) => {
      before = { plan: now.plan, monthlyPrice: now.monthly_price === null ? null : Number(now.monthly_price), included: now.included_units, endsAt: now.current_period_end, status: now.status };
      // A failed payment stays one until it is paid or somebody sets a new end.
      const sameEnd = dayOf(now.current_period_end) === dayOf(p.endsAt);
      const stillUnpaid = (now.status === 'grace' || now.status === 'past_due') && sameEnd;
      const status = p.cancelled ? 'cancelled' : stillUnpaid ? now.status : p.plan === 'pilot' ? 'trialing' : 'active';
      return {
        plan: p.plan,
        monthly_price: p.monthlyPrice,
        included_units: p.included,
        // The form knows the day only. The hour that Stripe gave stays.
        current_period_end: sameEnd ? now.current_period_end : p.endsAt,
        reading_factor: p.readingFactor,
        external_customer_id: p.billingCustomer,
        status,
        ...(status === 'grace' || status === 'past_due' ? {} : { grace_until: null }),
      };
    });
    await this.platform.setTenantPlan(id, p.plan);
    await this.log(by, 'plan.changed', id, { before, after: { ...p, billingCustomer: undefined } });
  }

  /** They paid some other way than by card, or got more time. */
  async markPaid(by: Operator, id: string, until: Date): Promise<void> {
    await this.find(id);
    await this.plans.change(id, (now) => ({ status: now.plan === 'pilot' ? 'trialing' : 'active', current_period_end: until, grace_until: null }));
    await this.log(by, 'plan.paid', id, { until });
  }

  /** How many lines of past quotes they may load, once the setup is agreed. */
  async allowPastQuotes(by: Operator, id: string, lines: number): Promise<void> {
    await this.find(id);
    await this.learning.allowPast(id, lines === PAST_QUOTES.included ? null : lines);
    await this.log(by, 'past_quotes.allowed', id, { lines });
  }

  async suspend(by: Operator, id: string, name: string): Promise<void> {
    if ((await this.find(id)).name.trim() !== name.trim()) throw badName();
    if (await this.platform.setTenantSuspended(id, true)) await this.log(by, 'workspace.suspended', id);
  }

  async resume(by: Operator, id: string): Promise<void> {
    await this.find(id);
    if (!(await this.platform.setTenantSuspended(id, false))) return;
    // What came in meanwhile was kept and is read now. If that fails they stay paused, because nothing else looks back that far.
    try {
      const paused = (await this.platform.listOperatorEvents(id, 200)).find((e) => e.action === 'workspace.suspended');
      await this.recovery.recover(id, { since: paused ? new Date(paused.at) : new Date(Date.now() - 90 * 86_400_000) });
    } catch (err) {
      await this.platform.setTenantSuspended(id, true);
      logJson('error', 'Kept mail could not be read', { tenantId: id, err: err instanceof Error ? err.message : String(err) });
      throw new AppError('INTERNAL', 'The workspace is still paused, because the mail that came in meanwhile could not be read. Try again in a few minutes.', HttpStatus.SERVICE_UNAVAILABLE);
    }
    await this.log(by, 'workspace.resumed', id);
  }

  async setNote(by: Operator, id: string, note: string): Promise<void> {
    await this.find(id);
    await this.platform.setTenantNote(id, note);
    await this.log(by, 'note', id);
  }

  async sendSignInLink(by: Operator, id: string, userId: string) {
    await this.find(id);
    const sent = await this.people.helpSignIn(id, userId);
    await this.log(by, 'sign_in_link', id, { shown: !sent.emailed });
    return sent;
  }

  async turnCodesOff(by: Operator, id: string, userId: string): Promise<void> {
    await this.find(id);
    await this.people.turnCodesOff({ tenantId: id, userId: null }, userId, 'Counterdesk support');
    await this.log(by, 'two_step_reset', id);
  }

  /** Runs everything that failed again, for after an outage. */
  async retryFailed(by: Operator, id: string): Promise<{ started: number }> {
    await this.find(id);
    const failed = await this.tenancy.withTenant(id, (tx) =>
      tx.rfq.findMany({ where: FAILED, select: { id: true }, take: 200 }),
    );
    let started = await this.recovery.recover(id, { failed: true });
    for (const f of failed) {
      try {
        await this.requeue.retry({ tenantId: id, userId: null }, f.id);
        started++;
      } catch (err) {
        logJson('warn', 'A failed request was not run again', { tenantId: id, rfqId: f.id, err: err instanceof Error ? err.message : String(err) });
      }
    }
    await this.log(by, 'retry_failed', id, { started });
    return { started };
  }

  async requestDeletion(by: Operator, id: string, name: string): Promise<{ deleteAfter: Date }> {
    if ((await this.find(id)).name.trim() !== name.trim()) throw badName();
    const deleteAfter = new Date(Date.now() + DELETION_WAIT_DAYS * 86_400_000);
    if (!(await this.platform.scheduleDeletion(id, by.id, deleteAfter))) {
      throw new AppError('INVALID_TRANSITION', 'This workspace is already going to be deleted', HttpStatus.CONFLICT);
    }
    await this.log(by, 'deletion.requested', id, { deleteAfter });
    return { deleteAfter };
  }

  async cancelDeletion(by: Operator, id: string): Promise<void> {
    await this.find(id);
    if (await this.platform.cancelDeletion(id)) await this.log(by, 'deletion.cancelled', id);
  }

  async system() {
    const answers = (work: Promise<unknown>) => work.then(() => true, () => false);
    const cfg = getConfig();
    const tenants = await this.platform.listActiveTenants();
    const [worker, database, redis, storage, reader, queues, ai] = await Promise.all([
      this.health.workerRuns().catch(() => false),
      answers(this.platform.getPgPool().query('SELECT 1')),
      answers(this.redis.getClient().ping()),
      answers(this.storage.check()),
      this.reader.health().then((h) => h.ok),
      Promise.all(
        this.queues.map(async (q) => {
          // “prioritized” are those that wait for their turn, which is nearly all.
          const n = await q.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed');
          return { name: q.name, waiting: (n.waiting ?? 0) + (n.prioritized ?? 0), active: n.active ?? 0, delayed: n.delayed ?? 0, failed: n.failed ?? 0 };
        }),
      ).catch(() => []),
      eachOf(tenants, (t) =>
        this.tenancy.withTenant(
          t.id,
          (tx) => tx.$queryRaw<Array<{ calls: number; failed: number }>>`
            SELECT count(*)::int AS calls, count(*) FILTER (WHERE outcome = 'failed')::int AS failed
            FROM public.llm_calls WHERE created_at > now() - interval '24 hours'
          `,
        ),
      ),
    ]);
    return {
      worker,
      database,
      redis,
      storage,
      reader,
      mail: this.mail.configured,
      payments: Boolean(cfg.STRIPE_WEBHOOK_SECRET),
      ai: {
        provider: cfg.LLM_PRIMARY_PROVIDER,
        calls: ai.reduce((n, [r]) => n + (r?.calls ?? 0), 0),
        failed: ai.reduce((n, [r]) => n + (r?.failed ?? 0), 0),
      },
      queues,
    };
  }

  private async states(): Promise<WorkspaceState[]> {
    return eachOf(await this.platform.listWorkspaces(), (w) => this.tenancy.withTenant(w.id, (tx) => workspaceState(tx, w)));
  }

  private async find(id: string): Promise<PlatformWorkspace> {
    const w = (await this.platform.listWorkspaces()).find((x) => x.id === id);
    if (!w) throw new AppError('NOT_FOUND', 'There is no such workspace', HttpStatus.NOT_FOUND);
    return w;
  }

  private log(by: Operator, action: string, tenantId: string, detail: object = {}): Promise<void> {
    return this.platform.logOperatorEvent({ operatorId: by.id, action, tenantId, detail });
  }
}
