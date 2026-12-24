import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';
import { QuotationsService } from './quotations.service.js';

@Processor(QUEUES.PRICE, { concurrency: AT_ONCE.QUICK })
export class PriceProcessor extends WorkerHost {
  constructor(private readonly quotations: QuotationsService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<unknown> {
    logJson('info', 'Processing price.draft', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'price.draft',
    });
    return this.quotations.runPriceDraft({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
      requestId: job.data.requestId,
    });
  }
}

@Processor(QUEUES.RULES, { concurrency: AT_ONCE.QUICK })
export class RulesProcessor extends WorkerHost {
  constructor(private readonly quotations: QuotationsService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<void> {
    logJson('info', 'Processing rules.check', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'rules.check',
    });
    await this.quotations.runRulesCheck({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
      requestId: job.data.requestId,
    });
  }
}

@Processor(QUEUES.NOTIFY)
export class NotifyProcessor extends WorkerHost {
  constructor(private readonly quotations: QuotationsService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<void> {
    logJson('info', 'Processing notify.draft', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'notify.draft',
    });
    await this.quotations.runNotifyDraft({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
    });
  }
}

