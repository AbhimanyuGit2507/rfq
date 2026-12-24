import crypto from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { getConfig } from '../../common/config.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { verifyWebhook } from '../intake/webhook-auth.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

/** Stripe signs the time it sent the event; an old capture cannot be replayed later. */
const SIGNATURE_MAX_AGE_SECONDS = 300;

type StripeEvent = {
  type?: string;
  data?: { object?: { customer?: string; subscription?: string; status?: string; plan?: string } };
};

/** The subscription status an event implies, or null when the event says nothing about it. */
function statusFromEvent(event: StripeEvent): 'trialing' | 'active' | 'grace' | 'cancelled' | null {
  switch (event.type) {
    case 'invoice.payment_failed':
      return 'grace';
    case 'invoice.paid':
    case 'invoice.payment_succeeded':
      return 'active';
    case 'customer.subscription.deleted':
      return 'cancelled';
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      switch (event.data?.object?.status) {
        case 'trialing':
          return 'trialing';
        case 'active':
          return 'active';
        case 'past_due':
        case 'unpaid':
          return 'grace';
        case 'canceled':
          return 'cancelled';
        default:
          return null;
      }
    default:
      return null;
  }
}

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
    @Body() payload: StripeEvent,
  ) {
    const parts = Object.fromEntries(
      (stripeSig ?? '').split(',').map((p) => {
        const idx = p.indexOf('=');
        return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['', ''];
      }),
    ) as Record<string, string | undefined>;
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(payload ?? {});
    const fresh = Math.abs(Date.now() / 1000 - Number(parts.t ?? NaN)) <= SIGNATURE_MAX_AGE_SECONDS;
    verifyWebhook('Billing', getConfig().STRIPE_WEBHOOK_SECRET, fresh ? parts.v1 : undefined, (secret) =>
      crypto.createHmac('sha256', secret).update(`${parts.t}.${raw}`).digest('hex'),
    );

    const nextStatus = statusFromEvent(payload);
    if (!nextStatus) return { ok: true, ignored: true };
    const extCustomerId = payload.data?.object?.customer;
    if (!extCustomerId) return { ok: true, ignored: true };
    const tenantId = await this.platform.resolveExternal('billing', extCustomerId);
    if (!tenantId) return { ok: true, unknownCustomer: true };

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

