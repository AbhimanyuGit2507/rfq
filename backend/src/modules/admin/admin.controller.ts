import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import { ExportsService } from './exports.service.js';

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

@Controller('v1')
export class AdminController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly redis: RedisService,
    private readonly sidecar: SidecarClient,
    private readonly audit: AuditService,
    private readonly exportsSvc: ExportsService,
    private readonly storage: StorageService,
    @InjectQueue(QUEUES.UNDERSTAND) private readonly understandQueue: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) private readonly customersQueue: Queue,
    @InjectQueue(QUEUES.MATCH) private readonly matchQueue: Queue,
    @InjectQueue(QUEUES.PRICE) private readonly priceQueue: Queue,
  ) {}

  @Get('admin/health')
  @RequirePermission('audit:view')
  async adminHealth(@CurrentSession() session: AuthenticatedSession) {
    const [sidecarStatus, mailboxes] = await Promise.all([
      this.sidecar.health(),
      this.tenancy.withTenant(session.tenantId, (tx) =>
        tx.mailbox.findMany({ select: { id: true, kind: true, status: true, last_message_at: true } }),
      ),
    ]);
    const queueCounts = await Promise.all([
      this.understandQueue.getJobCounts(),
      this.matchQueue.getJobCounts(),
      this.priceQueue.getJobCounts(),
    ]);
    await this.platform.getPgPool().query('SELECT 1');
    await this.redis.getClient().ping();

    return {
      db: 'ok',
      redis: 'ok',
      sidecar: sidecarStatus.ok ? 'ok' : 'down',
      queues: {
        understand: queueCounts[0],
        match: queueCounts[1],
        price: queueCounts[2],
      },
      mailboxes,
    };
  }

  @Get('admin/failed-jobs')
  @RequirePermission('admin:replay')
  async failedJobs(@CurrentSession() session: AuthenticatedSession) {
    const allQueues = [this.understandQueue, this.customersQueue, this.matchQueue, this.priceQueue];
    const items: Array<{ queue: string; jobId: string | undefined; name: string; entityId: string; failedReason: string }> = [];
    for (const q of allQueues) {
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
    const stagesOrder = [
      'understand.classify',
      'understand.parse',
      'understand.extract',
      'customers.resolve',
      'match.lines',
      'price.draft',
      'rules.check',
      'notify.draft',
    ];
    const startIdx = stagesOrder.indexOf(body.fromStage);
    const stagesToClear = stagesOrder.slice(startIdx);

    const reqInfo = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);

      const existingQuote = await tx.quotation.findFirst({ where: { rfq_id: rfqId } });
      if (existingQuote && existingQuote.status !== 'draft') {
        throw new AppError(
          'INVALID_TRANSITION',
          'Reviewed, approved, or sent quotes cannot be replayed (§10.6)',
          HttpStatus.CONFLICT,
        );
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

      if (startIdx <= stagesOrder.indexOf('understand.extract')) {
        await tx.rfqLine.deleteMany({ where: { rfq_id: rfqId } });
      }

      await tx.stageRun.deleteMany({
        where: { rfq_id: rfqId, stage: { in: stagesToClear } },
      });

      const prevStage = startIdx > 0 ? stagesOrder[startIdx - 1]! : 'intake.receive';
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
      return { messageId: rfq.message_id };
    });

    const requestId = crypto.randomUUID();
    const nonce = Date.now();
    const entityId = body.fromStage === 'understand.classify' ? reqInfo.messageId : rfqId;

    if (body.fromStage.startsWith('understand.')) {
      await this.understandQueue.add(
        body.fromStage,
        { tenantId: session.tenantId, entityId, requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `replay:${body.fromStage}:${rfqId}:${nonce}` },
      );
    } else if (body.fromStage === 'customers.resolve') {
      await this.customersQueue.add(
        'customers.resolve',
        { tenantId: session.tenantId, entityId, requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `replay:cust:${rfqId}:${nonce}` },
      );
    } else if (body.fromStage === 'match.lines') {
      await this.matchQueue.add(
        'match.lines',
        { tenantId: session.tenantId, entityId, requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `replay:match:${rfqId}:${nonce}` },
      );
    } else {
      await this.priceQueue.add(
        'price.draft',
        { tenantId: session.tenantId, entityId, requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `replay:price:${rfqId}:${nonce}` },
      );
    }

    return { ok: true, replayingFrom: body.fromStage };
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

  @Post('exports')
  @RequirePermission('admin:export')
  async createExport(@CurrentSession() session: AuthenticatedSession) {
    return this.exportsSvc.buildTenantExport(session.tenantId, session.userId);
  }

  @Get('exports/:id')
  @RequirePermission('admin:export')
  async getExport(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    const exp = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const found = await tx.exportJob.findUnique({ where: { id } });
      if (!found) throw new AppError('NOT_FOUND', 'Export not found', HttpStatus.NOT_FOUND);
      return found;
    });
    const downloadUrl = exp.file_key
      ? await this.storage.getPresignedGetUrl(exp.file_key, 3600)
      : null;
    return { ...exp, downloadUrl };
  }
}

