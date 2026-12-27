import { Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { IntakeService, type RecoverOptions } from '../intake/intake.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RequeueService } from './requeue.service.js';

const EVERY_MS = 10 * 60_000;

/**
 * Finds work that no job is left for. It runs on a timer of its own and not as a job, because the usual
 * reason is that Redis lost its jobs, and then a scheduled one would be lost with them.
 */
@Injectable()
export class RecoveryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly platform: PlatformService,
    private readonly intake: IntakeService,
    private readonly requeue: RequeueService,
  ) {}

  onApplicationBootstrap(): void {
    if (getConfig().MODE === 'api') return;
    this.timer = setInterval(() => void this.recoverAll(), EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  private async recoverAll(): Promise<void> {
    try {
      for (const t of await this.platform.listActiveTenants()) await this.recover(t.id);
    } catch (err) {
      logJson('error', 'Looking for lost work failed', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  async recover(tenantId: string, opts: RecoverOptions = {}): Promise<number> {
    return (await this.intake.resumeLostMail(tenantId, opts)) + (await this.requeue.resumeStuck(tenantId, opts.now));
  }
}
