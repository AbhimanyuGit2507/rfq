import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Redis } from 'ioredis';
import { getConfig } from '../../common/config.js';

@Injectable()
export class RedisService implements OnModuleDestroy {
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

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }
}
