import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';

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

/** Who asks for it. Null is Counterdesk itself. */
type Actor = { tenantId: string; userId: string | null };

/** Runs the pipeline again for one request, from a stage of it. */
/** A request that a person closed without a quote. */
export const SET_ASIDE = 'set_aside';

@Injectable()
export class RequeueService {
  private readonly queues: Map<string, Queue>;

  constructor(
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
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
      throw new AppError('INVALID_TRANSITION', 'Only a request that failed can be run again', HttpStatus.CONFLICT);
    }
    const failed = rfq.failure_code?.replace(/\.failed$/, '');
    // A purchase order is compared from its matched items, and a draft is checked as it is priced.
    const start = failed === 'orders.compare' ? 'match.lines' : failed === 'rules.check' ? 'price.draft' : failed;
    await this.replay(session, rfqId, REPLAY_STAGES.find((s) => s === start) ?? 'understand.classify');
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

  async replay(session: Actor, rfqId: string, fromStage: ReplayStage): Promise<void> {
    const startIdx = PIPELINE.findIndex((p) => p.stage === fromStage);
    const start = PIPELINE[startIdx]!;
    const toRun = PIPELINE.slice(startIdx);

    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);

      if (rfq.intent === 'PURCHASE_ORDER' && fromStage === 'price.draft') {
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
        data: { status: 'received', stage: prevStage, failure_code: null },
      });

      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: session.userId ? 'user' : 'system',
        actorId: session.userId,
        action: 'rfq.replay',
        entity: 'rfq',
        entityId: rfqId,
        after: { fromStage: fromStage },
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
        // Colons are allowed in a custom job id only as exactly three parts.
        { ...DEFAULT_JOB_OPTS, delay: REPLAY_DELAY_MS, jobId: `replay:${rfqId}:${Date.now()}` },
      );
    });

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
        this.queues.get(s.queue)!.getJob(`${s.prefix}:${tenantId}:${s.prefix === 'classify' ? messageId : rfqId}`),
      ),
    );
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
