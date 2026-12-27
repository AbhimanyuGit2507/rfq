import { WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { Job } from 'bullmq';
import { reportError } from '../../common/error-tracking.js';
import { logJson } from '../../common/logger.js';
import { LlmService } from '../llm/llm.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { FinalError, LimitReachedError, PlanEndedError } from './final-error.js';

/** Pipeline jobs whose entityId is an RFQ, with what a rep should be told. */
const RFQ_JOBS: Record<string, string> = {
  'understand.parse': 'An attachment could not be opened.',
  'understand.extract': 'The items could not be read from the request.',
  'customers.resolve': 'The customer could not be looked up.',
  'match.lines': 'The items could not be matched to the catalog.',
  'price.draft': 'The draft quote could not be priced.',
  'rules.check': 'The draft quote could not be checked.',
  'notify.draft': 'The draft is ready but its notification could not be sent.',
  'orders.compare': 'The purchase order could not be compared with the quote.',
};
const UNREADABLE = 'The message could not be read.';

const heldAs = (error: Error) => (error instanceof PlanEndedError ? 'plan.ended' : error instanceof LimitReachedError ? 'limit.reached' : null);

type PipelineJobData = {
  tenantId?: string;
  entityId?: string;
  replayRfqId?: string | null;
  rawKey?: string;
  relatedQuoteId?: string | null;
  presetCustomerId?: string | null;
};

/**
 * When a pipeline job has used up its retries, marks the RFQ as failed with a reason and notifies
 * the tenant. Without this the request sits in a working state for ever and nobody knows.
 */
@Injectable()
export class PipelineFailureService implements OnApplicationBootstrap {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly tenancy: TenancyService,
    private readonly llm: LlmService,
  ) {}

  onApplicationBootstrap(): void {
    for (const { instance } of this.discovery.getProviders()) {
      if (!(instance instanceof WorkerHost)) continue;
      instance.worker.on('failed', (job: Job | undefined, error: Error) => {
        // finishedOn is set only once BullMQ will not retry the job again.
        if (!job?.finishedOn) {
          logJson('warn', 'A job failed and will run again', {
            jobId: job?.id,
            stage: job?.name,
            attempt: job?.attemptsMade,
            err: error.message.slice(0, 300),
          });
          return;
        }
        if (!heldAs(error)) void reportError(error, { where: `job ${job.name}`, tenantId: (job.data as PipelineJobData | undefined)?.tenantId });
        this.handleFinalFailure(job, error).catch((err: unknown) =>
          logJson('error', 'Could not record a failed pipeline job', {
            jobId: job.id,
            stage: job.name,
            err: err instanceof Error ? err.message : String(err),
          }),
        );
      });
    }
  }

  async handleFinalFailure(job: Pick<Job, 'name' | 'data' | 'attemptsMade'>, error: Error): Promise<void> {
    const data = (job.data ?? {}) as PipelineJobData;
    const stage = job.name;
    if (!data.tenantId) return;
    const { tenantId } = data;

    if (stage === 'intake.receive') {
      // Nothing was saved yet, so there is no RFQ to mark; the stored message is the only trace.
      await this.tenancy.withTenant(tenantId, (tx) =>
        this.notify(tx, tenantId, null, 'intake.failed', { stage, reason: UNREADABLE, rawKey: data.rawKey ?? null }),
      );
      return;
    }
    if (!data.entityId || !(stage in RFQ_JOBS || stage === 'understand.classify')) return;
    const { entityId } = data;
    const held = heldAs(error);
    // The same answers would only fail again.
    if (!held && error instanceof FinalError) await this.llm.finished(entityId);
    const reason = error instanceof FinalError ? error.message : (RFQ_JOBS[stage] ?? UNREADABLE);

    await this.tenancy.withTenant(tenantId, async (tx) => {
      const rfq =
        stage === 'understand.classify'
          ? await this.rfqForMessage(tx, tenantId, entityId, data)
          : await tx.rfq.findUnique({ where: { id: entityId } });
      if (!rfq || rfq.status === 'closed') return;

      const now = new Date();
      await tx.stageRun.create({
        data: {
          tenant_id: tenantId,
          rfq_id: rfq.id,
          stage,
          attempt: job.attemptsMade,
          status: 'failed',
          error: { reason, message: error.message.slice(0, 1000) },
          started_at: now,
          finished_at: now,
        },
      });
      // The draft exists at this point, so a lost notification must not hide it as failed.
      if (stage !== 'notify.draft') {
        await tx.rfq.update({
          where: { id: rfq.id },
          data: { status: 'failed', failure_code: held ?? `${stage}.failed`, updated_at: now },
        });
      }
      // The admins were told about the plan or the limit. One more notice for each email would help nobody.
      if (!held) await this.notify(tx, tenantId, rfq.owner_user_id, 'rfq.failed', { rfqId: rfq.id, stage, reason });
    });
  }

  /** Classification creates the RFQ, so when it fails one is created here for the message to appear under. */
  private async rfqForMessage(tx: TenantTx, tenantId: string, messageId: string, data: PipelineJobData) {
    if (data.replayRfqId) return tx.rfq.findUnique({ where: { id: data.replayRfqId } });
    if (await tx.rfq.findFirst({ where: { message_id: messageId } })) return null;
    const message = await tx.message.findUnique({ where: { id: messageId } });
    if (!message) return null;
    const quote = data.relatedQuoteId
      ? await tx.quotation.findUnique({ where: { id: data.relatedQuoteId }, select: { owner_user_id: true } })
      : null;
    // What was known about the message is kept, because reading it again starts from this request.
    return tx.rfq.create({
      data: {
        related_quote_id: quote ? data.relatedQuoteId : null,
        customer_id: data.presetCustomerId ?? null,
        owner_user_id: quote?.owner_user_id ?? null,
        tenant_id: tenantId,
        message_id: messageId,
        intent: 'NEW_RFQ',
        status: 'failed',
        stage: 'intake.receive',
        header: { summary: message.subject ?? 'Unread message' },
        received_at: message.received_at,
      },
    });
  }

  private async notify(tx: TenantTx, tenantId: string, userId: string | null, kind: string, payload: object) {
    await tx.notification.create({ data: { tenant_id: tenantId, user_id: userId, kind, payload } });
  }
}
