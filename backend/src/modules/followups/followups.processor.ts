import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { FollowupsService } from './followups.service.js';

@Injectable()
@Processor(QUEUES.FOLLOWUPS)
export class FollowupsProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    private readonly followups: FollowupsService,
    @InjectQueue(QUEUES.FOLLOWUPS) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.add(
      'followups.tick',
      {},
      {
        repeat: { every: 15 * 60 * 1000 },
        jobId: 'followups:tick:schedule',
        removeOnComplete: true,
        removeOnFail: 20,
      },
    );
  }

  async process(job: Job): Promise<void> {
    if (job.name === 'followups.tick') {
      await this.followups.runTick();
    }
  }
}

