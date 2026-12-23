import crypto from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

@Controller('v1')
export class BillingController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
  ) {}

  @Get('billing')
  @RequirePermission('admin:billing')
  async getBilling(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const sub = await tx.billingSubscription.findUnique({ where: { tenant_id: session.tenantId } });
      const period = new Date().toISOString().slice(0, 7);
      const meter = await tx.usageMeter.findUnique({
        where: { tenant_id_period_metric: { tenant_id: session.tenantId, period, metric: 'document_units' } },
      });
      const used = Number(meter?.value ?? 0);
      const included = sub?.included_units ?? 300;
      return {
        plan: sub?.plan ?? 'pilot',
        status: sub?.status ?? 'active',
        includedUnits: included,
        usedUnitsThisMonth: used,
        overageUnits: Math.max(0, used - included),
        softWarning: used >= included * 0.8,
      };
    });
  }

  @Public()
  @Post('webhooks/billing')
  @HttpCode(200)
  async stripeWebhook(
    @Headers('stripe-signature') stripeSig: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() payload: { type?: string; data?: { object?: { customer?: string; subscription?: string; status?: string; plan?: string } } },
  ) {
    const secret = getConfig().STRIPE_WEBHOOK_SECRET;
    if (secret) {
      const parts = Object.fromEntries(
        (stripeSig ?? '').split(',').map((p) => {
          const idx = p.indexOf('=');
          return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['', ''];
        }),
      );
      if (!parts.t || !parts.v1) {
        throw new AppError('UNAUTHENTICATED', 'Missing Stripe webhook signature', HttpStatus.UNAUTHORIZED);
      }
      const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(payload ?? {});
      const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${raw}`).digest('hex');
      if (!constantTimeEqual(expected, parts.v1)) {
        throw new AppError('UNAUTHENTICATED', 'Invalid Stripe webhook signature', HttpStatus.UNAUTHORIZED);
      }
    }
    const extCustomerId = payload.data?.object?.customer;
    if (!extCustomerId) return { ok: true, ignored: true };
    const tenantId = await this.platform.resolveExternal('billing', extCustomerId);
    if (!tenantId) return { ok: true, unknownCustomer: true };

    const nextStatus =
      payload.type === 'invoice.payment_failed'
        ? 'grace'
        : payload.type === 'customer.subscription.deleted'
          ? 'cancelled'
          : 'active';

    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.billingSubscription.upsert({
        where: { tenant_id: tenantId },
        create: {
          tenant_id: tenantId,
          external_customer_id: extCustomerId,
          external_sub_id: payload.data?.object?.subscription ?? null,
          plan: payload.data?.object?.plan ?? 'starter',
          status: nextStatus,
          included_units: 1000,
        },
        update: {
          status: nextStatus,
          updated_at: new Date(),
        },
      });
    });

    return { ok: true, tenantId, status: nextStatus };
  }
}

