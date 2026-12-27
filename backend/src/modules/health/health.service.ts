import { createServer } from 'node:http';
import { Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { OperatorAlarms } from '../operator/alarms.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { LimitReachedError, PlanEndedError } from '../understanding/final-error.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';

const SEEN = 'worker:seen';
const BEAT_MS = 30_000;
/** Longer than a deploy takes to replace the worker. */
const SILENT_MS = 4 * 60_000;
/** A part that misses one check is often just being replaced. */
const MISSES = 3;
const WAITED_MS = 30 * 60_000;
const MANY_FAILED = 10;
const MANY_STARTS = 5;
const STARTS = 'worker:starts';
const ONCE_A_DAY = 'This email comes once a day while this lasts.';
const HELD_REASONS = new Set([new LimitReachedError().message, new PlanEndedError().message]);

@Injectable()
export class HealthService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly onStop: Array<() => void> = [];
  private readonly startedAt = Date.now();
  private readonly missed = new Map<string, number>();
  private readonly queues: Queue[];

  constructor(
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly alarms: OperatorAlarms,
    private readonly storage: StorageService,
    private readonly reader: SidecarClient,
    @InjectQueue(QUEUES.INTAKE) intake: Queue,
    @InjectQueue(QUEUES.UNDERSTAND) understand: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) customers: Queue,
    @InjectQueue(QUEUES.MATCH) match: Queue,
    @InjectQueue(QUEUES.PRICE) price: Queue,
    @InjectQueue(QUEUES.RULES) rules: Queue,
    @InjectQueue(QUEUES.ORDERS) orders: Queue,
  ) {
    this.queues = [intake, understand, customers, match, price, rules, orders];
  }

  /** The worker says that it is there. The API listens, because a stopped worker cannot call for help. */
  async onApplicationBootstrap(): Promise<void> {
    const { MODE } = getConfig();
    if (MODE !== 'api') {
      await this.started();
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

  async started(): Promise<void> {
    await this.redis.getClient().multi().incr(STARTS).expire(STARTS, 15 * 60).exec();
  }

  async watch(): Promise<void> {
    await this.watchWorker();
    await this.watchPart('reader', async () => (await this.reader.health()).ok, 'The document reader has stopped', [
      'Attachments cannot be opened. Requests that have one wait and are tried again for about an hour and a half.',
      'On the server, “sh scripts/server.sh ps” and “sh scripts/server.sh logs sidecar” show why.',
    ]);
    await this.watchPart('storage', () => this.storage.check().then(() => true), 'The file storage does not answer', [
      'New mail cannot be accepted, and files and PDFs cannot be opened. The mail provider keeps trying to deliver for some hours.',
      'Look at the storage provider: an outage, a full or unpaid account, or a key that has changed.',
    ]);
    await this.watchQueues();
    const redis = this.redis.getClient();
    const refused = await redis.get('ai:refused');
    if (refused) {
      await this.alarms.raise('ai-key', 'The AI provider refuses our calls', [
        `It answered: ${refused}`,
        'The key is wrong or blocked, or the account has no credit left. No request is read until that is solved. Afterwards, use “Read them again” on each customer’s page in the panel.',
      ], ONCE_A_DAY);
    }
    if (Number((await redis.get(STARTS)) ?? 0) >= MANY_STARTS) {
      await this.alarms.raise('worker-restarts', 'The Counterdesk worker keeps restarting', [
        `It has started ${MANY_STARTS} times or more within a quarter of an hour, so it is probably stopping on the same job each time.`,
        '“sh scripts/server.sh logs worker” shows the last line before each stop. Its memory limit is WORKER_MEMORY.',
      ], ONCE_A_DAY);
    }
  }

  private async watchPart(key: string, works: () => Promise<boolean>, title: string, lines: string[]): Promise<void> {
    if (await works().catch(() => false)) {
      this.missed.delete(key);
      return this.alarms.clear(key);
    }
    const missed = (this.missed.get(key) ?? 0) + 1;
    this.missed.set(key, missed);
    if (missed >= MISSES) await this.alarms.raise(key, title, lines, ONCE_A_DAY);
  }

  private async watchQueues(): Promise<void> {
    const now = Date.now();
    let waited = 0;
    let failed = 0;
    for (const queue of this.queues) {
      const next = await queue.getJobs(['waiting', 'prioritized'], 0, 20, true);
      for (const job of next) if (job) waited = Math.max(waited, now - job.timestamp);
      const last = await queue.getFailed(0, 50);
      failed += last.filter((j) => j && now - (j.finishedOn ?? 0) < 3_600_000 && !HELD_REASONS.has(j.failedReason)).length;
    }
    if (waited > WAITED_MS) {
      await this.alarms.raise('backlog', 'Requests have been waiting for more than half an hour', [
        `The oldest one next in line has waited ${Math.round(waited / 60_000)} minutes. The worker is overloaded or hangs.`,
        'System in the panel shows which queue is long. A second worker helps: “sh scripts/server.sh up -d --no-deps --scale worker=2 worker”.',
      ], ONCE_A_DAY);
    } else await this.alarms.clear('backlog');
    if (failed >= MANY_FAILED) {
      await this.alarms.raise('failures', `${failed} requests failed within an hour`, [
        'So many at once usually have one cause. The page of each customer in the panel lists what failed and at which step.',
        'Once it is solved, use “Read them again” on the customer’s page.',
      ], ONCE_A_DAY);
    }
  }

  private async watchWorker(): Promise<void> {
    if (await this.workerRuns()) return this.alarms.clear('worker');
    await this.alarms.raise('worker', 'The Counterdesk worker has stopped', [
      'It has not been heard for more than four minutes. New mail is kept, but nothing is read, priced or sent until it runs again.',
      'On the server, “sh scripts/server.sh ps” and “sh scripts/server.sh logs worker” show why.',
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
