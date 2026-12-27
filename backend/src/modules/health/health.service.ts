import { createServer } from 'node:http';
import { Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { OperatorAlarms } from '../operator/alarms.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

const SEEN = 'worker:seen';
const BEAT_MS = 30_000;
/** Longer than a deploy takes to replace the worker. */
const SILENT_MS = 4 * 60_000;

@Injectable()
export class HealthService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly onStop: Array<() => void> = [];
  private readonly startedAt = Date.now();

  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly alarms: OperatorAlarms,
  ) {}

  /** The worker says that it is there. The API listens, because a stopped worker cannot call for help. */
  async onApplicationBootstrap(): Promise<void> {
    const { MODE } = getConfig();
    if (MODE !== 'api') {
      await this.beat();
      this.every(BEAT_MS, () => this.beat());
    }
    if (MODE !== 'worker') this.every(60_000, () => this.watch());
  }

  async beat(): Promise<void> {
    await this.redis.getClient().set(SEEN, Date.now());
  }

  async workerRuns(): Promise<boolean> {
    // Before the first worker was ever seen, it gets as long as one that is being replaced.
    const seen = Number((await this.redis.getClient().get(SEEN)) ?? this.startedAt);
    return Date.now() - seen < SILENT_MS;
  }

  async watch(): Promise<void> {
    if (await this.workerRuns()) return this.alarms.clear('worker');
    await this.alarms.raise('worker', 'The Counterdesk worker has stopped', [
      'It has not been heard for more than four minutes. New mail is kept, but nothing is read, priced or sent until it runs again.',
      'On the server, “docker compose ps” and “docker compose logs worker” show why.',
    ], 'This email comes once a day while the worker is stopped.');
  }

  private every(ms: number, work: () => Promise<void>): void {
    const timer = setInterval(() => {
      work().catch((err: unknown) => logJson('warn', 'A health check could not be made', { err: err instanceof Error ? err.message : String(err) }));
    }, ms);
    timer.unref();
    this.onStop.push(() => clearInterval(timer));
  }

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
