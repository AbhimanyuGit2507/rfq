import { Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { isErpBusy } from '../erp/erp.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';
import { QuotationsService } from './quotations.service.js';

/** While the ERP is busy, say with an update of its item list, a draft steps aside for others and comes back. */
const COME_BACK_MS = 3_000;
/** After this long it is drafted at saved prices, with a warning. */
const GIVE_UP_MS = 10 * 60_000;

@Processor(QUEUES.PRICE, { concurrency: AT_ONCE.QUICK })
export class PriceProcessor extends WorkerHost {
  constructor(private readonly quotations: QuotationsService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>, token?: string): Promise<unknown> {
    logJson('info', 'Processing price.draft', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'price.draft',
    });
    const orBusy = Date.now() - job.timestamp < GIVE_UP_MS;
    try {
      return await this.quotations.runPriceDraft({
        tenantId: job.data.tenantId,
        rfqId: job.data.entityId,
        requestId: job.data.requestId,
        orBusy,
      });
    } catch (err) {
      if (!orBusy || !isErpBusy(err)) throw err;
      await job.moveToDelayed(Date.now() + COME_BACK_MS, token);
      throw new DelayedError();
    }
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

