import { createServer } from 'node:http';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

@Injectable()
export class HealthService implements OnApplicationShutdown {
  private readonly onStop: Array<() => void> = [];

  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
  ) {}

  /** Throws when the database or Redis does not answer. */
  async check(): Promise<{ ok: true; status: 'healthy'; ts: string }> {
    await this.platform.getPgPool().query('SELECT 1');
    await this.redis.getClient().ping();
    return { ok: true, status: 'healthy', ts: new Date().toISOString() };
  }

  /** A worker has no API, so it answers the health check on a small server of its own. */
  serve(port: number): void {
    const server = createServer((_req, res) => {
      this.check().then(
        (body) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)),
        () => res.writeHead(503).end(),
      );
    }).listen(port);
    this.onStop.push(() => server.close());
  }

  onApplicationShutdown(): void {
    for (const stop of this.onStop) stop();
  }
}
