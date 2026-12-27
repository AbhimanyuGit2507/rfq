import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { AuditService } from '../audit/audit.service.js';
import { RedisService } from '../redis/redis.service.js';
import { giveBackAcceptance } from '../orders/acceptance.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { SET_ASIDE } from '../understanding/final-error.js';
import { DEFAULT_JOB_OPTS, ON_ITS_WAY, PARSED_INTENTS, QUEUES } from '../understanding/pipeline.constants.js';

export const REPLAY_STAGES = [
  'understand.classify',
  'understand.parse',
  'understand.extract',
  'customers.resolve',
  'match.lines',
  'price.draft',
] as const;
type ReplayStage = (typeof REPLAY_STAGES)[number];

/** Pipeline order, with the queue and job id prefix each stage uses for one request. */
const PIPELINE = [
  { stage: 'understand.classify', queue: QUEUES.UNDERSTAND, prefix: 'classify' },
  { stage: 'understand.parse', queue: QUEUES.UNDERSTAND, prefix: 'parse' },
  { stage: 'understand.extract', queue: QUEUES.UNDERSTAND, prefix: 'extract' },
  { stage: 'customers.resolve', queue: QUEUES.CUSTOMERS, prefix: 'cust' },
  { stage: 'match.lines', queue: QUEUES.MATCH, prefix: 'match' },
  { stage: 'price.draft', queue: QUEUES.PRICE, prefix: 'price' },
  { stage: 'orders.compare', queue: QUEUES.ORDERS, prefix: 'orders' },
  { stage: 'rules.check', queue: QUEUES.RULES, prefix: 'rules' },
  { stage: 'notify.draft', queue: QUEUES.NOTIFY, prefix: 'notify' },
] as const;

/** Gives the replay's database changes time to commit before a worker can pick the job up. */
const REPLAY_DELAY_MS = 1_000;

const STUCK_AFTER_MS = 10 * 60_000;
/** After this many tries in a day the request is shown as failed, so that somebody looks at it. */
const MAX_RESUMES = 3;

/** The step that comes after the last one a request finished. */
function nextStep(rfq: { stage: string; intent: string }) {
  const after: Record<string, string> = {
    'intake.receive': 'understand.classify',
    'match.lines': rfq.intent === 'PURCHASE_ORDER' ? 'orders.compare' : 'price.draft',
    'price.draft': 'rules.check',
  };
  const idx = PIPELINE.findIndex((p) => p.stage === rfq.stage);
  const name = after[rfq.stage] ?? PIPELINE[idx + 1]?.stage;
  return PIPELINE.find((p) => p.stage === name);
}

/** Read, but no draft yet: such a request always has a job, unless the queue lost it. */
const WORKING = {
  OR: [
    { status: { in: ['received', 'parsing', 'extracted', 'matched'] } },
    { status: 'needs_attention', stage: 'understand.classify' },
  ],
  NOT: { stage: 'understand.classify', intent: { notIn: [...PARSED_INTENTS] } },
};

/** Who asks for it. Null is Counterdesk itself. */
type Actor = { tenantId: string; userId: string | null };


/** Colons are allowed in a custom job id only as exactly three parts. One email can hold several requests, so reading one again has an id of its own. */
const jobIdOf = (s: { prefix: string }, tenantId: string, rfq: { id: string }): string =>
  s.prefix === 'classify' ? `replay:${rfq.id}:classify` : `${s.prefix}:${tenantId}:${rfq.id}`;

/** Runs the pipeline again for one request, from a stage of it. */
@Injectable()
export class RequeueService {
  private readonly queues: Map<string, Queue>;

  constructor(
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    @InjectQueue(QUEUES.UNDERSTAND) understand: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) customers: Queue,
    @InjectQueue(QUEUES.MATCH) match: Queue,
    @InjectQueue(QUEUES.PRICE) price: Queue,
    @InjectQueue(QUEUES.RULES) rules: Queue,
    @InjectQueue(QUEUES.NOTIFY) notify: Queue,
    @InjectQueue(QUEUES.ORDERS) orders: Queue,
  ) {
    this.queues = new Map([understand, customers, match, price, rules, notify, orders].map((q) => [q.name, q]));
  }

  /** What a rep may do: run a request that failed again, or open one that was filed as a copy. */
  async retry(session: Actor, rfqId: string): Promise<void> {
    const rfq = await this.tenancy.withTenant(session.tenantId, (tx) => tx.rfq.findUnique({ where: { id: rfqId } }));
    if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);
    if (rfq.status === 'closed' && rfq.failure_code === SET_ASIDE) return this.takeBack(session, rfqId);
    if (rfq.status === 'closed' && ['duplicate', 'auto_reply'].includes(rfq.failure_code ?? '')) {
      return this.replay(session, rfqId, 'understand.classify');
    }
    if (rfq.status !== 'failed') {
      const [stuck] = await this.tenancy.withTenant(session.tenantId, (tx) => tx.rfq.findMany({ where: { ...WORKING, id: rfqId } }));
      if (stuck && (await this.resume(session.tenantId, stuck))) return;
      if (stuck) throw new AppError('INVALID_TRANSITION', 'This request is still being read. Try again in a few minutes.', HttpStatus.CONFLICT);
      throw new AppError('INVALID_TRANSITION', 'Only a request that failed can be run again', HttpStatus.CONFLICT);
    }
    const failed = rfq.failure_code?.replace(/\.failed$/, '');
    // A purchase order is compared from its matched items, and a draft is checked as it is priced.
    const start = failed === 'orders.compare' ? 'match.lines' : failed === 'rules.check' ? 'price.draft' : failed;
    await this.replay(session, rfqId, REPLAY_STAGES.find((s) => s === start) ?? 'understand.classify');
  }

  /** Queues the next step of requests whose job is gone, as after Redis was restored from an older copy. */
  async resumeStuck(tenantId: string, now = Date.now()): Promise<number> {
    const working = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.rfq.findMany({ where: { ...WORKING, received_at: { lt: new Date(now - STUCK_AFTER_MS) } }, orderBy: { received_at: 'asc' }, take: 500 }),
    );
    let resumed = 0;
    for (const rfq of working) if (await this.resume(tenantId, rfq)) resumed++;
    return resumed;
  }

  /** False when the request is still on its way. */
  private async resume(tenantId: string, rfq: { id: string; message_id: string; stage: string; intent: string }): Promise<boolean> {
    const next = nextStep(rfq);
    if (!next) return false;
    const queue = this.queues.get(next.queue)!;
    const id = jobIdOf(next, tenantId, rfq);
    // The step before hands over as its last act, so it may be about to do this itself.
    const before = PIPELINE.find((p) => p.stage === rfq.stage);
    const last = before && (await this.queues.get(before.queue)!.getJob(jobIdOf(before, tenantId, rfq)));
    if (last && ON_ITS_WAY.has(await last.getState())) return false;
    const job = await queue.getJob(id);
    if (job) {
      if (ON_ITS_WAY.has(await job.getState())) return false;
      await job.remove();
    }

    const redis = this.redis.getClient();
    const tries = await redis.incr(`resumed:${rfq.id}`);
    if (tries === 1) await redis.expire(`resumed:${rfq.id}`, 86_400);
    if (tries > MAX_RESUMES) {
      await this.tenancy.withTenant(tenantId, (tx) => tx.rfq.update({ where: { id: rfq.id }, data: { status: 'failed', failure_code: `${next.stage}.failed`, updated_at: new Date() } }));
      return false;
    }
    logJson('warn', 'A request had lost its place in the queue and is run again', { tenantId, rfqId: rfq.id, stage: next.stage });
    const classify = next.prefix === 'classify';
    await queue.add(
      next.stage,
      { tenantId, entityId: classify ? rfq.message_id : rfq.id, requestId: crypto.randomUUID(), ...(classify ? { replayRfqId: rfq.id } : {}) },
      { ...DEFAULT_JOB_OPTS, jobId: id },
    );
    return true;
  }

  /** A request a person closed goes back to where it was. Nothing done on it is lost. */
  private async takeBack(session: Actor, rfqId: string): Promise<void> {
    const drafted = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUniqueOrThrow({ where: { id: rfqId } });
      const quote = await tx.quotation.count({ where: { rfq_id: rfqId } });
      const answer = Boolean((rfq.header as { changes?: unknown } | null)?.changes);
      if (!quote && !answer) return false;
      await tx.rfq.update({ where: { id: rfqId }, data: { status: quote ? 'drafted' : 'needs_attention', failure_code: null } });
      await this.audit.log(tx, { tenantId: session.tenantId, actorType: 'user', actorId: session.userId, action: 'rfq.reopened', entity: 'rfq', entityId: rfqId });
      return true;
    });
    if (!drafted) await this.replay(session, rfqId, 'understand.classify');
  }

  async replay(session: Actor, rfqId: string, fromStage: ReplayStage, asWhat?: 'NEW_RFQ'): Promise<void> {
    const startIdx = PIPELINE.findIndex((p) => p.stage === fromStage);
    const start = PIPELINE[startIdx]!;
    const toRun = PIPELINE.slice(startIdx);

    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);

      if ((asWhat ?? rfq.intent) === 'PURCHASE_ORDER' && fromStage === 'price.draft') {
        throw new AppError('VALIDATION_FAILED', 'A purchase order has no pricing stage', HttpStatus.BAD_REQUEST);
      }

      const existingQuote = await tx.quotation.findFirst({ where: { rfq_id: rfqId } });
      if (existingQuote && existingQuote.status !== 'draft') {
        throw new AppError(
          'INVALID_TRANSITION',
          'Reviewed, approved, or sent quotes cannot be replayed (§10.6)',
          HttpStatus.CONFLICT,
        );
      }

      const order = await tx.inboundOrder.findFirst({ where: { rfq_id: rfqId } });
      if (order && order.status !== 'pending_review') {
        throw new AppError(
          'INVALID_TRANSITION',
          'An order that has been reviewed cannot be replayed (§10.6)',
          HttpStatus.CONFLICT,
        );
      }

      await this.clearJobs(session.tenantId, rfqId, rfq.message_id, toRun);

      if (order) {
        await tx.orderDifference.deleteMany({ where: { order_id: order.id } });
        await tx.inboundOrderLine.deleteMany({ where: { order_id: order.id } });
        await tx.inboundOrder.delete({ where: { id: order.id } });
        await giveBackAcceptance(tx, order.id);
      }
      if (existingQuote) {
        const vers = await tx.quoteVersion.findMany({ where: { quotation_id: existingQuote.id } });
        const vIds = vers.map((v) => v.id);
        if (vIds.length) {
          await tx.quoteException.deleteMany({ where: { version_id: { in: vIds } } });
          await tx.quoteLine.deleteMany({ where: { version_id: { in: vIds } } });
          await tx.quoteVersion.deleteMany({ where: { id: { in: vIds } } });
        }
        await tx.quotation.delete({ where: { id: existingQuote.id } });
      }

      if (fromStage.startsWith('understand.')) {
        await tx.rfqLine.deleteMany({ where: { rfq_id: rfqId } });
      }

      await tx.stageRun.deleteMany({
        where: { rfq_id: rfqId, stage: { in: toRun.map((p) => p.stage) } },
      });

      const prevStage = PIPELINE[startIdx - 1]?.stage ?? 'intake.receive';
      await tx.rfq.update({
        where: { id: rfqId },
        data: { status: 'received', stage: prevStage, failure_code: null, ...(asWhat ? { intent: asWhat } : {}) },
      });

      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: session.userId ? 'user' : 'system',
        actorId: session.userId,
        action: 'rfq.replay',
        entity: 'rfq',
        entityId: rfqId,
        after: { fromStage, ...(asWhat ? { asWhat } : {}) },
      });

      // Queued last and inside the transaction: if this fails, the draft and lines above are kept.
      const replayingClassify = fromStage === 'understand.classify';
      await this.queues.get(start.queue)!.add(
        fromStage,
        {
          tenantId: session.tenantId,
          entityId: replayingClassify ? rfq.message_id : rfqId,
          requestId: crypto.randomUUID(),
          ...(replayingClassify ? { replayRfqId: rfqId } : {}),
        },
        { ...DEFAULT_JOB_OPTS, delay: REPLAY_DELAY_MS, jobId: jobIdOf(start, session.tenantId, rfq) },
      );
    });

  }

  /** What was taken for a purchase order is a request for a quote. */
  async quoteInstead(session: Actor, rfqId: string): Promise<void> {
    const { rfq, read } = await this.tenancy.withTenant(session.tenantId, async (tx) => ({
      rfq: await tx.rfq.findUnique({ where: { id: rfqId }, select: { intent: true } }),
      read: await tx.stageRun.count({ where: { rfq_id: rfqId, stage: 'understand.parse', status: 'ok' } }),
    }));
    if (rfq?.intent !== 'PURCHASE_ORDER') throw new AppError('INVALID_TRANSITION', 'This was not taken for a purchase order', HttpStatus.CONFLICT);
    await this.replay(session, rfqId, read ? 'understand.extract' : 'understand.parse', 'NEW_RFQ');
  }

  /**
   * Finished jobs stay in the queue for a while, and a stage uses the same job id every time, so a
   * later stage would be skipped on a replay unless its old job is removed first.
   */
  private async clearJobs(
    tenantId: string,
    rfqId: string,
    messageId: string,
    stages: ReadonlyArray<(typeof PIPELINE)[number]>,
  ): Promise<void> {
    const old = await Promise.all(
      stages.map((s) =>
        this.queues.get(s.queue)!.getJob(jobIdOf(s, tenantId, { id: rfqId })),
      ),
    );
    if (stages.some((s) => s.prefix === 'classify')) old.push(await this.queues.get(QUEUES.UNDERSTAND)!.getJob(`classify:${tenantId}:${messageId}`));
    const jobs = old.filter((j) => j !== undefined);
    const states = await Promise.all(jobs.map((j) => j.getState()));
    if (states.includes('active')) {
      throw new AppError(
        'INVALID_TRANSITION',
        'This request is still being processed. Try again in a moment.',
        HttpStatus.CONFLICT,
      );
    }
    for (const job of jobs) await job.remove();
  }
}
