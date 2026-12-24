import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { QUEUES } from './pipeline.constants.js';
import { AT_ONCE } from './turns.js';
import { UnderstandingService } from './understanding.service.js';

// Mostly waiting for the model, so one long document must not hold up everyone else's mail.
@Processor(QUEUES.UNDERSTAND, { concurrency: AT_ONCE.READ })
export class UnderstandingProcessor extends WorkerHost {
  constructor(private readonly understanding: UnderstandingService) {
    super();
  }

  async process(
    job: Job<{
      tenantId: string;
      entityId: string;
      requestId: string;
      relatedQuoteId?: string | null;
      presetCustomerId?: string | null;
      replayRfqId?: string | null;
    }>,
  ): Promise<unknown> {
    logJson('info', `Processing ${job.name}`, {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: job.name,
    });

    switch (job.name) {
      case 'understand.classify':
        return this.understanding.runClassify({
          tenantId: job.data.tenantId,
          messageId: job.data.entityId,
          requestId: job.data.requestId,
          relatedQuoteId: job.data.relatedQuoteId,
          presetCustomerId: job.data.presetCustomerId,
          replayRfqId: job.data.replayRfqId,
        });
      case 'understand.parse':
        return this.understanding.runParse({
          tenantId: job.data.tenantId,
          rfqId: job.data.entityId,
          requestId: job.data.requestId,
        });
      case 'understand.extract':
        return this.understanding.runExtract({
          tenantId: job.data.tenantId,
          rfqId: job.data.entityId,
          requestId: job.data.requestId,
        });
      default:
        throw new Error(`Unknown job in understand queue: ${job.name}`);
    }
  }
}

