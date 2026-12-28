import { InjectQueue } from '@nestjs/bullmq';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { reportError } from '../../common/error-tracking.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { AfterPlanEnded, CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import { AuthService, type AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { namesOf } from '../workspace/ownership.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import { ExportsService } from './exports.service.js';
import { REPLAY_STAGES, RequeueService } from './requeue.service.js';

const DELETION_WAIT_DAYS = 7;
const DeleteWorkspaceSchema = z.object({ name: z.string().min(1), password: z.string().min(1) });

const ClientErrorSchema = z.object({
  name: z.string().regex(/^\w{1,80}$/),
  page: z.string().max(200),
  stack: z.string().max(8_000),
});

const ReplaySchema = z.object({ fromStage: z.enum(REPLAY_STAGES) });

@Controller('v1')
export class AdminController {
  private readonly queues: Map<string, Queue>;

  constructor(
    private readonly auth: AuthService,
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly sidecar: SidecarClient,
    private readonly audit: AuditService,
    private readonly exportsSvc: ExportsService,
    private readonly storage: StorageService,
    private readonly requeue: RequeueService,
    @InjectQueue(QUEUES.INTAKE) intake: Queue,
    @InjectQueue(QUEUES.UNDERSTAND) understand: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) customers: Queue,
    @InjectQueue(QUEUES.MATCH) match: Queue,
    @InjectQueue(QUEUES.PRICE) price: Queue,
    @InjectQueue(QUEUES.RULES) rules: Queue,
    @InjectQueue(QUEUES.NOTIFY) notify: Queue,
    @InjectQueue(QUEUES.ORDERS) orders: Queue,
  ) {
    this.queues = new Map(
      [intake, understand, customers, match, price, rules, notify, orders].map((q) => [q.name, q]),
    );
  }

  @Get('admin/health')
  @RequirePermission('audit:view')
  async adminHealth(@CurrentSession() session: AuthenticatedSession) {
    const [sidecarStatus, mailboxes] = await Promise.all([
      this.sidecar.health(),
      this.tenancy.withTenant(session.tenantId, (tx) =>
        tx.mailbox.findMany({ select: { id: true, kind: true, status: true, last_message_at: true } }),
      ),
    ]);
    const queues = Object.fromEntries(
      await Promise.all([...this.queues].map(async ([name, q]) => [name, await q.getJobCounts()] as const)),
    );
    await this.platform.getPgPool().query('SELECT 1');
    await this.redis.getClient().ping();

    return {
      db: 'ok',
      redis: 'ok',
      sidecar: sidecarStatus.ok ? 'ok' : 'down',
      queues,
      mailboxes,
    };
  }

  @Get('admin/failed-jobs')
  @RequirePermission('admin:replay')
  async failedJobs(@CurrentSession() session: AuthenticatedSession) {
    const items: Array<{ queue: string; jobId: string | undefined; name: string; entityId: string; failedReason: string }> = [];
    for (const q of this.queues.values()) {
      // The queues are shared by every workspace, so this one's may be far down the list.
      const failed = await q.getFailed(0, 5_000);
      for (const j of failed) {
        if ((j.data as { tenantId?: string })?.tenantId === session.tenantId) {
          items.push({
            queue: q.name,
            jobId: j.id,
            name: j.name,
            entityId: (j.data as { entityId?: string }).entityId ?? '',
            failedReason: j.failedReason,
          });
        }
      }
    }
    return { items };
  }

  @Post('admin/rfqs/:id/replay')
  @RequirePermission('admin:replay')
  async replay(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') rfqId: string,
    @Body(new ZodValidationPipe(ReplaySchema)) body: z.infer<typeof ReplaySchema>,
  ) {
    await this.requeue.replay(session, rfqId, body.fromStage);
    return { ok: true, replayingFrom: body.fromStage };
  }

  /** Runs a job again that gave up, such as mail that could not be stored. */
  @Post('admin/failed-jobs/:queue/:jobId/retry')
  @RequirePermission('admin:replay')
  async retryJob(@CurrentSession() session: AuthenticatedSession, @Param('queue') queue: string, @Param('jobId') jobId: string) {
    const job = await this.queues.get(queue)?.getJob(jobId);
    if (!job || (job.data as { tenantId?: string }).tenantId !== session.tenantId || !(await job.isFailed())) {
      throw new AppError('NOT_FOUND', 'That job is no longer waiting', HttpStatus.NOT_FOUND);
    }
    if (queue === QUEUES.INTAKE) {
      await job.retry('failed', { resetAttemptsMade: true });
      return { ok: true };
    }
    // The request was marked as failed, and a stage does nothing for a request it already passed.
    const { entityId } = job.data as { entityId?: string };
    const rfq = await this.tenancy.withTenant(session.tenantId, (tx) =>
      tx.rfq.findFirst({ where: { status: 'failed', OR: [{ id: entityId }, { message_id: entityId }] } }),
    );
    if (!rfq) {
      await job.retry('failed', { resetAttemptsMade: true });
      return { ok: true };
    }
    await this.requeue.retry(session, rfq.id);
    await job.remove().catch(() => undefined);
    return { ok: true };
  }

  @Get('audit')
  @RequirePermission('audit:view')
  async auditLog(
    @CurrentSession() session: AuthenticatedSession,
    @Query('entity') entity?: string,
    @Query('action') action?: string,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.auditEvent.findMany({
        where: {
          ...(entity ? { entity } : {}),
          ...(action ? { action: { contains: action } } : {}),
        },
        orderBy: { at: 'desc' },
        take: 100,
      });
      const names = await namesOf(tx, [...items.map((i) => i.actor_id), ...items.filter((i) => i.entity === 'user').map((i) => i.entity_id)]);
      return {
        items: items.map((i) => ({
          ...i,
          // Nothing but the super admin panel changes somebody's sign-in without being that company's admin.
          who: names.get(i.actor_id ?? '') ?? (i.entity === 'user' && i.actor_type === 'system' ? 'Counterdesk support' : null),
          about: i.entity === 'user' && i.entity_id !== i.actor_id ? names.get(i.entity_id ?? '') ?? null : null,
        })),
      };
    });
  }

  @Get('admin/usage')
  @RequirePermission('audit:view')
  async usage(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const meters = await tx.usageMeter.findMany({ orderBy: { period: 'desc' } });
      const llmTotals = await tx.$queryRaw<Array<{ calls: string; cost: string | null }>>`
        SELECT count(*)::text AS calls, sum(cost_usd)::text AS cost
        FROM public.llm_calls
      `;
      return {
        meters: meters.map((m) => ({ ...m, value: m.value.toString() })),
        llm: llmTotals[0] ?? { calls: '0', cost: '0' },
      };
    });
  }

  /** A page that broke in someone's browser. Says where, never what was on the page. */
  @AfterPlanEnded()
  @Post('client-errors')
  @HttpCode(204)
  async clientError(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ClientErrorSchema)) body: z.infer<typeof ClientErrorSchema>,
  ): Promise<void> {
    const err = new Error('Browser error');
    err.name = body.name;
    err.stack = body.stack;
    logJson('warn', 'A page broke in the browser', { tenantId: session.tenantId, page: body.page, name: body.name });
    void reportError(err, { where: `browser ${body.page}`, tenantId: session.tenantId });
  }

  @AfterPlanEnded()
  @Post('exports')
  @RequirePermission('admin:export')
  async createExport(@CurrentSession() session: AuthenticatedSession) {
    return this.exportsSvc.request(session.tenantId, session.userId);
  }

  /** The newest one, so whoever left the page while it was made finds it again. */
  @Get('exports')
  @RequirePermission('admin:export')
  async latestExport(@CurrentSession() session: AuthenticatedSession) {
    return { latest: await this.exportsSvc.latest(session.tenantId) };
  }

  @Get('exports/:id')
  @RequirePermission('admin:export')
  async getExport(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.exportsSvc.get(session.tenantId, id);
  }

  /** Starts the waiting time. Until it is over, anyone with this permission can call it off. */
  @AfterPlanEnded()
  @Post('workspace/deletion')
  @RequirePermission('admin:delete_workspace')
  async requestDeletion(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(DeleteWorkspaceSchema)) body: z.infer<typeof DeleteWorkspaceSchema>,
  ) {
    const workspace = await this.platform.getWorkspace(session.tenantId);
    if (body.name.trim() !== workspace?.name.trim()) {
      throw new AppError('VALIDATION_FAILED', 'That is not the name of this workspace', HttpStatus.BAD_REQUEST);
    }
    await this.auth.confirmPassword(session, body.password);
    const deleteAfter = new Date(Date.now() + DELETION_WAIT_DAYS * 86_400_000);
    if (!(await this.platform.scheduleDeletion(session.tenantId, session.userId, deleteAfter))) {
      throw new AppError('INVALID_TRANSITION', 'This workspace is already going to be deleted', HttpStatus.CONFLICT);
    }
    await this.logDeletion(session, 'workspace.deletion_requested', { deleteAfter });
    return { deleteAfter };
  }

  @AfterPlanEnded()
  @Delete('workspace/deletion')
  @RequirePermission('admin:delete_workspace')
  async cancelDeletion(@CurrentSession() session: AuthenticatedSession) {
    if (!(await this.platform.cancelDeletion(session.tenantId))) {
      throw new AppError('INVALID_TRANSITION', 'There is no deletion to cancel', HttpStatus.CONFLICT);
    }
    await this.logDeletion(session, 'workspace.deletion_cancelled');
    return { ok: true };
  }

  private async logDeletion(session: AuthenticatedSession, action: string, after?: object): Promise<void> {
    await this.tenancy.withTenant(session.tenantId, (tx) =>
      this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action,
        entity: 'tenant',
        entityId: session.tenantId,
        after,
      }),
    );
  }
}
