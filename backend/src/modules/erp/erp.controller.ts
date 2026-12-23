import crypto from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { DocTypeSchema, ErpProviderSchema } from '@cd/contracts';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { ErpService } from './erp.service.js';

const ConnectSchema = z.object({
  credentials: z.record(z.string(), z.unknown()).default({}),
  externalKey: z.string().optional(),
});

const SyncReqSchema = z.object({
  entity: z.enum(['catalog', 'customers']).default('catalog'),
  mode: z.enum(['full', 'delta']).default('delta'),
});

const WriteQuoteSchema = z.object({
  docType: DocTypeSchema.default('ESTIMATE'),
  buyerPo: z.string().optional(),
  retryFailed: z.boolean().optional(),
});

@Controller('v1')
export class ErpController {
  constructor(
    private readonly erp: ErpService,
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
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
      return { items };
    });
  }

  @Get('erp/health')
  async health(@CurrentSession() session: AuthenticatedSession) {
    return this.erp.checkHealth(session.tenantId);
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
    const token = getConfig().INTUIT_WEBHOOK_VERIFIER_TOKEN;
    if (token) {
      const raw = req.rawBody ?? Buffer.from(JSON.stringify(payload ?? {}));
      const expected = crypto.createHmac('sha256', token).update(raw).digest('base64');
      if (!intuitSig || !constantTimeEqual(expected, intuitSig)) {
        throw new AppError('UNAUTHENTICATED', 'Invalid Intuit webhook signature', HttpStatus.UNAUTHORIZED);
      }
    }
    const realmId = payload.eventNotifications?.[0]?.realmId;
    if (!realmId) return { ok: true, ignored: true };
    const tenantId = await this.platform.resolveExternal('intuit', realmId);
    if (!tenantId) return { ok: true, unknownRealm: true };
    await this.erp.syncEntity({ tenantId, entity: 'catalog', mode: 'delta' });
    return { ok: true, tenantId };
  }
}

