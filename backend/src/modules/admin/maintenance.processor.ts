import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { reportError } from '../../common/error-tracking.js';
import { logJson } from '../../common/logger.js';
import { AlertsService } from '../notifications/alerts.service.js';
import { PlanNoticesService } from '../billing/plan-notices.service.js';
import { PlanService } from '../billing/plan.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { WeeklyService } from '../reports/weekly.service.js';
import { StorageService } from '../storage/storage.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { ExportsService } from './exports.service.js';

const ALERTS = 'alerts.email';

/** Hourly housekeeping: expired downloads, and workspaces whose deletion is due (§23.6). */
@Injectable()
@Processor(QUEUES.MAINTENANCE)
export class MaintenanceProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    private readonly platform: PlatformService,
    private readonly storage: StorageService,
    private readonly exportsSvc: ExportsService,
    private readonly weekly: WeeklyService,
    private readonly alerts: AlertsService,
    private readonly plans: PlanService,
    private readonly planNotices: PlanNoticesService,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'maintenance-tick',
      { every: 60 * 60_000 },
      { name: 'maintenance.tick', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
    await this.queue.upsertJobScheduler('alerts-tick', { every: 5 * 60_000 }, { name: ALERTS, opts: { removeOnComplete: true, removeOnFail: 20 } });
  }

  async process(job: Job): Promise<void> {
    if (job.name === ALERTS) {
      for (const t of await this.platform.listActiveTenants()) await this.attempt('alert emails', t.id, () => this.alerts.runFor(t.id));
      return;
    }
    await this.deleteDueWorkspaces();
    await this.platform.forgetOld();
    for (const t of await this.platform.listActiveTenants()) {
      await this.attempt('export clean-up', t.id, () => this.exportsSvc.cleanUp(t.id));
      await this.attempt('plan notices', t.id, () => this.planNotices.runFor(t.id));
      await this.attempt('kept mail', t.id, () => this.plans.readKeptMail(t.id));
      await this.attempt('weekly results', t.id, () => this.weekly.runFor(t.id));
    }
  }

  async deleteDueWorkspaces(): Promise<void> {
    for (const tenantId of await this.platform.advanceDeletions()) {
      await this.attempt('workspace deletion', tenantId, async () => {
        // Files first: once the rows are gone nothing would start this again.
        const files = await this.storage.deleteTenantObjects(tenantId);
        await this.platform.removeTenantRows(tenantId);
        logJson('info', 'Workspace deleted', { tenantId, files });
      });
    }
  }

  /** One workspace's problem must not stop the others. The next hour tries again. */
  private async attempt(what: string, tenantId: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (err) {
      logJson('error', `Maintenance failed: ${what}`, { tenantId, err: err instanceof Error ? err.message : String(err) });
      void reportError(err, { where: `maintenance: ${what}`, tenantId });
    }
  }
}
