import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { reportError } from '../../common/error-tracking.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import { AuthService, type AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import { ExportsService } from './exports.service.js';

const DELETION_WAIT_DAYS = 7;
const DeleteWorkspaceSchema = z.object({ name: z.string().min(1), password: z.string().min(1) });

const ClientErrorSchema = z.object({
  name: z.string().regex(/^\w{1,80}$/),
  page: z.string().max(200),
  stack: z.string().max(8_000),
});

const ReplaySchema = z.object({
  fromStage: z.enum([
    'understand.classify',
    'understand.parse',
    'understand.extract',
    'customers.resolve',
    'match.lines',
    'price.draft',
  ]),
});

/** Pipeline order, with the queue and job id prefix each stage uses for one request. */
const PIPELINE = [
  { stage: 'understand.classify', queue: QUEUES.UNDERSTAND, prefix: 'classify' },
  { stage: 'understand.parse', queue: QUEUES.UNDERSTAND, prefix: 'parse' },
  { stage: 'understand.extract', queue: QUEUES.UNDERSTAND, prefix: 'extract' },
  { stage: 'customers.resolve', queue: QUEUES.CUSTOMERS, prefix: 'cust' },
  { stage: 'match.lines', queue: QUEUES.MATCH, prefix: 'match' },
  { stage: 'price.draft', queue: QUEUES.PRICE, prefix: 'price' },
  { stage: 'orders.compare', queue: QUEUES.ORDERS, prefix: 'orders' },
  { stage: 'rules.check', queue: QUEUES.RULES, prefix: 'rules' },
  { stage: 'notify.draft', queue: QUEUES.NOTIFY, prefix: 'notify' },
] as const;

/** Gives the replay's database changes time to commit before a worker can pick the job up. */
const REPLAY_DELAY_MS = 1_000;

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
      const failed = await q.getFailed(0, 50);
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
    const startIdx = PIPELINE.findIndex((p) => p.stage === body.fromStage);
    const start = PIPELINE[startIdx]!;
    const toRun = PIPELINE.slice(startIdx);

    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);

      if (rfq.intent === 'PURCHASE_ORDER' && body.fromStage === 'price.draft') {
        throw new AppError('VALIDATION_FAILED', 'A purchase order has no pricing stage', HttpStatus.BAD_REQUEST);
      }

      const existingQuote = await tx.quotation.findFirst({ where: { rfq_id: rfqId } });
      if (existingQuote && existingQuote.status !== 'draft') {
        throw new AppError(
          'INVALID_TRANSITION',
          'Reviewed, approved, or sent quotes cannot be replayed (§10.6)',
          HttpStatus.CONFLICT,
        );
      }

      const order = await tx.inboundOrder.findFirst({ where: { rfq_id: rfqId } });
      if (order && order.status !== 'pending_review') {
        throw new AppError(
          'INVALID_TRANSITION',
          'An order that has been reviewed cannot be replayed (§10.6)',
          HttpStatus.CONFLICT,
        );
      }

      await this.clearJobs(session.tenantId, rfqId, rfq.message_id, toRun);

      if (order) {
        await tx.orderDifference.deleteMany({ where: { order_id: order.id } });
        await tx.inboundOrderLine.deleteMany({ where: { order_id: order.id } });
        await tx.inboundOrder.delete({ where: { id: order.id } });
      }
      if (existingQuote) {
        const vers = await tx.quoteVersion.findMany({ where: { quotation_id: existingQuote.id } });
        const vIds = vers.map((v) => v.id);
        if (vIds.length) {
          await tx.quoteException.deleteMany({ where: { version_id: { in: vIds } } });
          await tx.quoteLine.deleteMany({ where: { version_id: { in: vIds } } });
          await tx.quoteVersion.deleteMany({ where: { id: { in: vIds } } });
        }
        await tx.quotation.delete({ where: { id: existingQuote.id } });
      }

      if (body.fromStage.startsWith('understand.')) {
        await tx.rfqLine.deleteMany({ where: { rfq_id: rfqId } });
      }

      await tx.stageRun.deleteMany({
        where: { rfq_id: rfqId, stage: { in: toRun.map((p) => p.stage) } },
      });

      const prevStage = PIPELINE[startIdx - 1]?.stage ?? 'intake.receive';
      await tx.rfq.update({
        where: { id: rfqId },
        data: { status: 'received', stage: prevStage, failure_code: null },
      });

      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'rfq.replay',
        entity: 'rfq',
        entityId: rfqId,
        after: { fromStage: body.fromStage },
      });

      // Queued last and inside the transaction: if this fails, the draft and lines above are kept.
      const replayingClassify = body.fromStage === 'understand.classify';
      await this.queues.get(start.queue)!.add(
        body.fromStage,
        {
          tenantId: session.tenantId,
          entityId: replayingClassify ? rfq.message_id : rfqId,
          requestId: crypto.randomUUID(),
          ...(replayingClassify ? { replayRfqId: rfqId } : {}),
        },
        // Colons are allowed in a custom job id only as exactly three parts.
        { ...DEFAULT_JOB_OPTS, delay: REPLAY_DELAY_MS, jobId: `replay:${rfqId}:${Date.now()}` },
      );
    });

    return { ok: true, replayingFrom: body.fromStage };
  }

  /**
   * Finished jobs stay in the queue for a while, and a stage uses the same job id every time, so a
   * later stage would be skipped on a replay unless its old job is removed first.
   */
  private async clearJobs(
    tenantId: string,
    rfqId: string,
    messageId: string,
    stages: ReadonlyArray<(typeof PIPELINE)[number]>,
  ): Promise<void> {
    const old = await Promise.all(
      stages.map((s) =>
        this.queues.get(s.queue)!.getJob(`${s.prefix}:${tenantId}:${s.prefix === 'classify' ? messageId : rfqId}`),
      ),
    );
    const jobs = old.filter((j) => j !== undefined);
    const states = await Promise.all(jobs.map((j) => j.getState()));
    if (states.includes('active')) {
      throw new AppError(
        'INVALID_TRANSITION',
        'This request is still being processed. Try again in a moment.',
        HttpStatus.CONFLICT,
      );
    }
    for (const job of jobs) await job.remove();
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
      return { items };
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

  @Post('exports')
  @RequirePermission('admin:export')
  async createExport(@CurrentSession() session: AuthenticatedSession) {
    return this.exportsSvc.request(session.tenantId, session.userId);
  }

  @Get('exports/:id')
  @RequirePermission('admin:export')
  async getExport(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.exportsSvc.get(session.tenantId, id);
  }

  /** Starts the waiting time. Until it is over, anyone with this permission can call it off. */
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
