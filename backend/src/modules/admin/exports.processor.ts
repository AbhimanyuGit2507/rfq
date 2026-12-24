import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Job } from 'bullmq';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { ExportsService } from './exports.service.js';

@Injectable()
@Processor(QUEUES.EXPORT)
export class ExportsProcessor extends WorkerHost {
  constructor(private readonly exportsSvc: ExportsService) {
    super();
  }

  async process(job: Job<{ tenantId: string; exportId: string }>): Promise<void> {
    await this.exportsSvc.build(job.data.tenantId, job.data.exportId);
  }
}
