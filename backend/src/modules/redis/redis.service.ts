import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { getConfig } from '../../common/config.js';
import { REDIS_ANSWER_MS } from '../../common/redis-connection.js';

@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly client: Redis;

  constructor() {
    const cfg = getConfig();
    this.client = new Redis(cfg.REDIS_URL, {
      maxRetriesPerRequest: null, // required for BullMQ compatibility
      commandTimeout: REDIS_ANSWER_MS,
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
