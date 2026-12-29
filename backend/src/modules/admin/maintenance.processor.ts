import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { DelayedError, type Job, type Queue } from 'bullmq';
import { reportError } from '../../common/error-tracking.js';
import { logJson } from '../../common/logger.js';
import { AlertsService } from '../notifications/alerts.service.js';
import { PlanNoticesService } from '../billing/plan-notices.service.js';
import { PlanService } from '../billing/plan.service.js';
import { MeaningService, READ_MEANINGS } from '../catalog/meaning.service.js';
import { CatalogService, READ_CATALOG } from '../catalog/catalog.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { WeeklyService } from '../reports/weekly.service.js';
import { LearningService, PROVE } from '../learning/learning.service.js';
import { SetupReminders } from './setup-reminders.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { StorageService } from '../storage/storage.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { SEND_UPDATES, UpdatesSender } from '../updates/updates-sender.service.js';
import { ExportsService } from './exports.service.js';

const ALERTS = 'alerts.email';
const FORGET = 'maintenance.forget';
const DAY = 86_400_000;

/** Hourly housekeeping: expired downloads, and workspaces whose deletion is due (§23.6). */
@Injectable()
@Processor(QUEUES.MAINTENANCE)
export class MaintenanceProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    private readonly platform: PlatformService,
    private readonly storage: StorageService,
    private readonly exportsSvc: ExportsService,
    private readonly weekly: WeeklyService,
    private readonly setupReminders: SetupReminders,
    private readonly alerts: AlertsService,
    private readonly plans: PlanService,
    private readonly planNotices: PlanNoticesService,
    private readonly tenancy: TenancyService,
    private readonly updates: UpdatesSender,
    private readonly catalog: CatalogService,
    private readonly learning: LearningService,
    private readonly meanings: MeaningService,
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
    await this.queue.upsertJobScheduler('forget-tick', { every: 24 * 60 * 60_000 }, { name: FORGET, opts: { removeOnComplete: true, removeOnFail: 20 } });
    await this.queue.upsertJobScheduler('alerts-tick', { every: 5 * 60_000 }, { name: ALERTS, opts: { removeOnComplete: true, removeOnFail: 20 } });
  }

  async process(job: Job<{ tenantId?: string }>, token?: string): Promise<void> {
    if (job.name === READ_CATALOG && job.data.tenantId) return this.catalog.readAgain(job.data.tenantId);
    if (job.name === PROVE && job.data.tenantId) return this.learning.prove(job.data.tenantId);
    if (job.name === READ_MEANINGS && job.data.tenantId) {
      if (await this.meanings.readSome(job.data.tenantId)) {
        // A big catalog takes an hour. In between, everything else in this queue gets its turn.
        await job.moveToDelayed(Date.now() + 100, token);
        throw new DelayedError();
      }
      return this.meanings.readDocuments(job.data.tenantId);
    }
    if (job.name === SEND_UPDATES) return this.updates.run();
    if (job.name === ALERTS) {
      // One that waited for the mail account, or was cut off by a restart.
      await this.updates.run().catch((err) => reportError(err, { where: 'maintenance: product updates' }));
      for (const t of await this.platform.listActiveTenants()) await this.attempt('alert emails', t.id, () => this.alerts.runFor(t.id));
      return;
    }
    if (job.name === FORGET) return this.forgetOld();
    await this.deleteDueWorkspaces();
    for (const t of await this.platform.listActiveTenants()) {
      await this.attempt('export clean-up', t.id, () => this.exportsSvc.cleanUp(t.id));
      await this.attempt('plan notices', t.id, () => this.planNotices.runFor(t.id));
      await this.attempt('kept mail', t.id, () => this.plans.readKeptMail(t.id));
      await this.attempt('meaning of items', t.id, () => this.meanings.readLeftOver(t.id));
      await this.attempt('weekly results', t.id, () => this.weekly.runFor(t.id));
      await this.attempt('setup reminder', t.id, () => this.setupReminders.runFor(t.id));
    }
  }

  /** Once a day: what nobody needs any more. Requests, quotes and the customer's own mail stay. */
  async forgetOld(today = Date.now()): Promise<void> {
    await this.platform.forgetOld();
    await this.storage.deleteOlderThan('quarantine/', new Date(today - 30 * DAY));
    for (const t of await this.platform.listActiveTenants()) {
      await this.attempt('old AI answers', t.id, async () => {
        await this.storage.deleteOlderThan(`llm/${t.id}/`, new Date(today - 90 * DAY));
        await this.tenancy.withTenant(t.id, (tx) => tx.$executeRaw`DELETE FROM public.llm_calls WHERE created_at < now() - interval '13 months'`);
      });
      await this.attempt('learning', t.id, () => this.learning.prove(t.id));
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
