import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { AT_ONCE } from '../understanding/turns.js';
import { OrdersService } from './orders.service.js';

@Processor(QUEUES.ORDERS, { concurrency: AT_ONCE.QUICK })
export class OrdersProcessor extends WorkerHost {
  constructor(private readonly orders: OrdersService) {
    super();
  }

  async process(job: Job<{ tenantId: string; entityId: string; requestId: string }>): Promise<unknown> {
    logJson('info', 'Processing orders.compare', {
      requestId: job.data.requestId,
      tenantId: job.data.tenantId,
      jobId: job.id,
      stage: 'orders.compare',
    });
    return this.orders.runCompare({
      tenantId: job.data.tenantId,
      rfqId: job.data.entityId,
    });
  }
}

