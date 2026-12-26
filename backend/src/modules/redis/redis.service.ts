import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { getConfig } from '../../common/config.js';

@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly client: Redis;

  constructor() {
    const cfg = getConfig();
    this.client = new Redis(cfg.REDIS_URL, {
      maxRetriesPerRequest: null, // required for BullMQ compatibility
    });
  }

  getClient(): Redis {
    return this.client;
  }

  /** After the jobs and the open requests, which still use it. */
  async onApplicationShutdown(): Promise<void> {
    await this.client.quit();
  }
}
