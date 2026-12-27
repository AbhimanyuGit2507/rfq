import crypto from 'node:crypto';
import { Body, Controller, Delete, Get, Header, Headers, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { DocTypeSchema, ErpProviderSchema } from '@cd/contracts';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { planEnded } from '../billing/plan.service.js';
import { verifyWebhook } from '../intake/webhook-auth.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { ErpCheckService } from './erp-check.service.js';
import { ErpService } from './erp.service.js';

const ConnectSchema = z.object({
  credentials: z.record(z.string(), z.unknown()).default({}),
  externalKey: z.string().optional(),
});

const SyncReqSchema = z.object({
  entity: z.enum(['catalog', 'customers', 'price_rules']).default('catalog'),
  mode: z.enum(['full', 'delta']).default('delta'),
});

const WriteQuoteSchema = z.object({
  docType: DocTypeSchema.default('ESTIMATE'),
  buyerPo: z.string().optional(),
  retryFailed: z.boolean().optional(),
});

const ChargeMappingSchema = z.object({
  freightItemId: z.string().min(1).nullable().optional(),
  miscItemId: z.string().min(1).nullable().optional(),
});

@Controller('v1')
export class ErpController {
  constructor(
    private readonly erp: ErpService,
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly checks: ErpCheckService,
  ) {}

  @Post('erp/connect/:provider')
  @RequirePermission('admin:connectors')
  async connect(
    @CurrentSession() session: AuthenticatedSession,
    @Param('provider') providerRaw: string,
    @Body(new ZodValidationPipe(ConnectSchema)) body: z.infer<typeof ConnectSchema>,
  ) {
    const parsed = ErpProviderSchema.safeParse(providerRaw.toUpperCase());
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', `Unsupported ERP provider: ${providerRaw}`, HttpStatus.BAD_REQUEST);
    }
    return this.erp.connectProvider({
      tenantId: session.tenantId,
      userId: session.userId,
      provider: parsed.data,
      credentials: body.credentials,
      externalKey: body.externalKey,
    });
  }

  @Delete('erp/connection')
  @RequirePermission('admin:connectors')
  async disconnect(@CurrentSession() session: AuthenticatedSession) {
    await this.erp.disconnect(session.tenantId, session.userId);
    return { ok: true };
  }

  @Post('erp/sync')
  @RequirePermission('admin:connectors')
  async sync(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(SyncReqSchema)) body: z.infer<typeof SyncReqSchema>,
  ) {
    return this.erp.syncEntity({
      tenantId: session.tenantId,
      entity: body.entity,
      mode: body.mode,
    });
  }

  @Get('erp/sync-runs')
  async listSyncRuns(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.syncRun.findMany({ orderBy: { started_at: 'desc' }, take: 50 });
      const conn = await tx.erpConnection.findFirst({
        where: { status: { not: 'disconnected' } },
        orderBy: { updated_at: 'desc' },
        select: { id: true },
      });
      const lastSuccess = conn
        ? await tx.syncCursor.findMany({ where: { connection_id: conn.id }, select: { entity: true, last_success_at: true } })
        : [];
      return {
        items: items.map(({ errors, ...run }) => ({ ...run, reason: ((errors ?? []) as Array<{ message?: string }>)[0]?.message ?? null })),
        lastSuccess,
      };
    });
  }

  @Get('erp/health')
  async health(@CurrentSession() session: AuthenticatedSession) {
    return this.erp.checkHealth(session.tenantId);
  }

  /** What arrived from the ERP, to compare with its own reports. */
  @Get('erp/check')
  @RequirePermission('admin:connectors')
  async lastCheck(@CurrentSession() session: AuthenticatedSession) {
    return { report: await this.checks.last(session.tenantId) };
  }

  @Post('erp/check')
  @HttpCode(200)
  @RequirePermission('admin:connectors')
  async check(@CurrentSession() session: AuthenticatedSession) {
    return { report: await this.checks.run(session) };
  }

  @Get('erp/check.csv')
  @RequirePermission('admin:connectors')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="connection-check.csv"')
  checkCsv(@CurrentSession() session: AuthenticatedSession) {
    return this.checks.csv(session.tenantId);
  }

  /** ERP items for freight and for lines that are not in the catalog. */
  @Get('erp/charge-mapping')
  @RequirePermission('admin:connectors')
  async getChargeMapping(@CurrentSession() session: AuthenticatedSession) {
    return this.erp.getChargeMapping(session.tenantId);
  }

  @Post('erp/charge-mapping')
  @RequirePermission('admin:connectors')
  async setChargeMapping(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ChargeMappingSchema)) body: z.infer<typeof ChargeMappingSchema>,
  ) {
    return this.erp.setChargeMapping(session.tenantId, session.userId, body);
  }

  @Post('quotes/:id/write')
  @RequirePermission('erp:write')
  async writeQuote(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') quotationId: string,
    @Body(new ZodValidationPipe(WriteQuoteSchema)) body: z.infer<typeof WriteQuoteSchema>,
  ) {
    return this.erp.writeQuoteToErp({
      tenantId: session.tenantId,
      quotationId,
      userId: session.userId,
      docType: body.docType,
      buyerPo: body.buyerPo,
      retryFailed: body.retryFailed,
    });
  }

  @Get('quotes/:id/writes')
  async listWrites(@CurrentSession() session: AuthenticatedSession, @Param('id') quotationId: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.erpWritebackLog.findMany({
        where: { quotation_id: quotationId },
        orderBy: { created_at: 'desc' },
      });
      return { items };
    });
  }

  @Public()
  @Post('webhooks/intuit')
  @HttpCode(200)
  async intuitWebhook(
    @Headers('intuit-signature') intuitSig: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() payload: { eventNotifications?: Array<{ realmId?: string }> },
  ) {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(payload ?? {}));
    verifyWebhook('Intuit', getConfig().INTUIT_WEBHOOK_VERIFIER_TOKEN, intuitSig, (secret) =>
      crypto.createHmac('sha256', secret).update(raw).digest('base64'),
    );
    const realmId = payload.eventNotifications?.[0]?.realmId;
    if (!realmId) return { ok: true, ignored: true };
    const tenantId = await this.platform.resolveExternal('intuit', realmId);
    if (!tenantId) return { ok: true, unknownRealm: true };
    if (await this.tenancy.withTenant(tenantId, planEnded)) return { ok: true, ignored: true };
    await this.erp.syncEntity({ tenantId, entity: 'catalog', mode: 'delta' });
    return { ok: true, tenantId };
  }
}

