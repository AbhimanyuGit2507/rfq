import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { AppError } from '../../common/errors.js';
import { planEnded } from '../billing/plan.service.js';
import { logJson } from '../../common/logger.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { MoneyService } from '../money/money.service.js';
import { ErpDocumentsService } from './erp-documents.service.js';
import { ErpService, type SyncEntity } from './erp.service.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CHECK_EVERY = 15 * MINUTE;
/** Just under an hour, so a check every 15 minutes gives a sync every hour. */
const DUE_AFTER = 55 * MINUTE;
const STUCK_AFTER = 2 * 60 * MINUTE;

/**
 * A full read finds items deleted in the ERP. It keeps the ERP busy for a while, so it waits for
 * the night, unless it is overdue because that computer is off at night.
 */
export function needsFullRead(lastFull: Date | null, now: Date, timezone: string): boolean {
  if (!lastFull) return true;
  const age = now.getTime() - lastFull.getTime();
  if (age < 7 * DAY) return false;
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: timezone }).format(now));
  return hour < 5 || age > 9 * DAY;
}

/** Keeps items, customers and prices up to date without anyone pressing a button (§17.4). */
@Injectable()
@Processor(QUEUES.ERP_SYNC, { concurrency: 4 })
export class ErpSyncProcessor extends WorkerHost implements OnModuleInit {
  constructor(
    private readonly erp: ErpService,
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly documents: ErpDocumentsService,
    private readonly money: MoneyService,
    @InjectQueue(QUEUES.ERP_SYNC) private readonly queue: Queue,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      'erp-sync-tick',
      { every: CHECK_EVERY },
      { name: 'erp.sync.tick', opts: { removeOnComplete: true, removeOnFail: 20 } },
    );
  }

  async process(job: Job<{ tenantId?: string }>): Promise<void> {
    if (job.name === 'erp.sync.tick') {
      for (const t of await this.platform.listActiveTenants()) await this.erp.syncSoon(t.id);
    } else if (job.name === 'erp.sync.tenant' && job.data.tenantId) {
      await this.syncTenant(job.data.tenantId);
    }
  }

  async syncTenant(tenantId: string): Promise<void> {
    if (await this.tenancy.withTenant(tenantId, planEnded)) return;
    const conn = await this.erp.getActiveConnection(tenantId);
    if (!conn || conn.provider === 'CSV') return;
    if (conn.status !== 'connected' && !(await this.erp.checkHealth(tenantId)).ok) return;

    const now = new Date();
    const state = await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.syncRun.updateMany({
        where: { status: 'running', started_at: { lt: new Date(now.getTime() - STUCK_AFTER) } },
        data: { status: 'failed', finished_at: now, errors: [{ message: 'The sync stopped before it was finished' }] },
      });
      const cursors = await tx.syncCursor.findMany({ where: { connection_id: conn.id } });
      const fullRead = await tx.syncRun.findFirst({
        where: { connection_id: conn.id, entity: 'catalog', mode: 'full', status: 'success' },
        orderBy: { started_at: 'desc' },
      });
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId }, select: { timezone: true } });
      return {
        last: new Map(cursors.map((c) => [c.entity, c.last_success_at?.getTime() ?? 0])),
        fullRead: fullRead?.started_at ?? null,
        timezone: settings?.timezone ?? 'UTC',
      };
    });

    // Items come before prices, because a price is stored with its item.
    const entities: SyncEntity[] = ['catalog', 'customers'];
    if (this.erp.canSyncPrices(conn.provider, tenantId)) entities.push('price_rules');
    for (const entity of entities) {
      const full = entity === 'catalog' && needsFullRead(state.fullRead, now, state.timezone);
      if (!full && now.getTime() - (state.last.get(entity) ?? 0) < DUE_AFTER) continue;
      try {
        await this.erp.syncEntity({ tenantId, entity, mode: full ? 'full' : 'delta' });
      } catch (err) {
        // The failed run is on record, and the next check tries again.
        logJson('warn', 'Scheduled ERP sync failed', {
          tenantId,
          entity,
          code: err instanceof AppError ? err.code : undefined,
          err: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }
    // Invoices and bills name items and customers, so they come last, and a problem with them stops nothing else.
    try {
      if (await this.documents.refresh(tenantId)) await this.money.check(tenantId);
    } catch (err) {
      logJson('warn', 'Reading invoices and bills failed', { tenantId, code: err instanceof AppError ? err.code : undefined, err: err instanceof Error ? err.message : String(err) });
    }
  }
}
