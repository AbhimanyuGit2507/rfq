import crypto from 'node:crypto';
import { Body, Controller, Get, Headers, HttpCode, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual } from '../../common/crypto.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { verifyWebhook } from '../intake/webhook-auth.js';
import { PlatformService } from '../platform/platform.service.js';
import { type PaymentEvent, readPaymentEvent } from './payment-event.js';
import { PlanService } from './plan.service.js';

/** Stripe signs the time it sent the event; an old capture cannot be replayed later. */
const SIGNATURE_MAX_AGE_SECONDS = 300;

@Controller('v1')
export class BillingController {
  constructor(
    private readonly plans: PlanService,
    private readonly platform: PlatformService,
  ) {}

  @Get('billing')
  @RequirePermission('admin:billing')
  getBilling(@CurrentSession() session: AuthenticatedSession) {
    return this.plans.describe(session.tenantId);
  }

  @Public()
  @Post('webhooks/billing')
  @HttpCode(200)
  async stripeWebhook(@Headers('stripe-signature') header: string | undefined, @Req() req: RawBodyRequest<Request>, @Body() payload: PaymentEvent) {
    const parts = (header ?? '').split(',').map((p) => p.trim().split('='));
    const sentAt = parts.find(([k]) => k === 't')?.[1];
    const raw = req.rawBody?.toString('utf8') ?? '';
    const sign = (secret: string) => crypto.createHmac('sha256', secret).update(`${sentAt}.${raw}`).digest('hex');
    // There is one signature for each secret while a secret is being replaced.
    const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
    const secret = getConfig().STRIPE_WEBHOOK_SECRET;
    const fresh = Math.abs(Date.now() / 1000 - Number(sentAt ?? NaN)) <= SIGNATURE_MAX_AGE_SECONDS;
    const signature = fresh ? (signatures.find((v) => secret && constantTimeEqual(v, sign(secret))) ?? signatures[0]) : undefined;
    verifyWebhook('Billing', secret, signature, sign);

    const news = readPaymentEvent(payload);
    if (!news) return { ok: true, ignored: true };
    const tenantId = await this.platform.resolveBilling(news.customer);
    if (!tenantId) return { ok: true, unknownCustomer: true };
    const changed = await this.plans.change(tenantId, news.change);
    return changed ? { ok: true } : { ok: true, outdated: true };
  }
}
