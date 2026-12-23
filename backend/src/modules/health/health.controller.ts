import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/auth.guard.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

@Controller('v1/health')
export class HealthController {
  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
  ) {}

  @Public()
  @Get()
  async health() {
    await this.platform.getPgPool().query('SELECT 1');
    await this.redis.getClient().ping();
    return { ok: true, status: 'healthy', ts: new Date().toISOString() };
  }
}

