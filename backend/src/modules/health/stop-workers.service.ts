import { WorkerHost } from '@nestjs/bullmq';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

/**
 * The first step of stopping: takes no new jobs and waits for those that run. The database and Redis
 * close in the last step (onApplicationShutdown), so a job never loses them halfway.
 */
@Injectable()
export class StopWorkers implements OnModuleDestroy {
  constructor(private readonly discovery: DiscoveryService) {}

  async onModuleDestroy(): Promise<void> {
    const hosts = this.discovery.getProviders().map((p) => p.instance as unknown).filter((i): i is WorkerHost => i instanceof WorkerHost);
    await Promise.all(hosts.map((h) => h.worker.close()));
  }
}
