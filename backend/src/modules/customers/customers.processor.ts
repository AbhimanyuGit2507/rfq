import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';
import { CustomersService } from './customers.service.js';

@Processor(QUEUES.CUSTOMERS, { concurrency: AT_ONCE.QUICK })
export class CustomersProcessor extends WorkerHost {
  constructor(private readonly customers: CustomersService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<void> {
    logJson('info', 'Processing customers.resolve', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'customers.resolve',
    });
    await this.customers.resolveForRfq({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
      requestId: job.data.requestId,
    });
  }
}

