import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';
import { MatchingService } from './matching.service.js';

@Processor(QUEUES.MATCH, { concurrency: AT_ONCE.MATCH })
export class MatchingProcessor extends WorkerHost {
  constructor(private readonly matching: MatchingService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<unknown> {
    logJson('info', 'Processing match.lines', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'match.lines',
    });
    return this.matching.matchLinesForRfq({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
      requestId: job.data.requestId,
    });
  }
}

