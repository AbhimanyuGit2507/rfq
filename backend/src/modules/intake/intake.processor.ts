import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { IntakeService } from './intake.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';

@Processor(QUEUES.INTAKE, { concurrency: AT_ONCE.QUICK })
export class IntakeProcessor extends WorkerHost {
  constructor(private readonly intake: IntakeService) {
    super();
  }

  async process(
    job: Job<{
      tenantId: string;
      mailboxId: string;
      channel: string;
      rawKey: string;
      requestId: string;
    }>,
  ): Promise<unknown> {
    logJson('info', 'Processing intake.receive', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'intake.receive',
    });
    return this.intake.processRawMime({ ...job.data, receivedAt: new Date(job.timestamp) });
  }
}

