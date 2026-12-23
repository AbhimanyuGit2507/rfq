import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Queue } from 'bullmq';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual } from '../../common/crypto.js';
import { Public } from '../auth/auth.guard.js';
import { PlatformService } from '../platform/platform.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { AppError } from '../../common/errors.js';

@Controller('v1/webhooks')
export class ChannelsController {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    @InjectQueue(QUEUES.UNDERSTAND) private readonly understandQueue: Queue,
  ) {}

  private async ingestExternalTextMessage(params: {
    provider: string;
    externalKey: string;
    channel: 'GRAPH' | 'GMAIL' | 'META_WHATSAPP' | 'SMS';
    externalMessageId: string;
    senderAddress: string;
    subject: string | null;
    bodyText: string;
  }) {
    const tenantId = await this.platform.resolveExternal(params.provider, params.externalKey);
    if (!tenantId) return { ok: true, ignored: true };

    const msgId = crypto.randomUUID();
    const rawKey = `raw/${tenantId}/${params.channel.toLowerCase()}/${msgId}.json`;
    await this.storage.putObject(rawKey, JSON.stringify(params), 'application/json');

    await this.tenancy.withTenant(tenantId, async (tx) => {
      let mb = await tx.mailbox.findFirst({ where: { kind: params.channel === 'GRAPH' ? 'graph' : params.channel === 'GMAIL' ? 'gmail' : 'whatsapp' } });
      if (!mb) {
        mb = await tx.mailbox.create({
          data: {
            tenant_id: tenantId,
            kind: params.channel === 'GRAPH' ? 'graph' : params.channel === 'GMAIL' ? 'gmail' : 'whatsapp',
            display_address: params.externalKey,
            intake_address: `${params.provider}-${params.externalKey}`,
          },
        });
      }
      await tx.message.create({
        data: {
          id: msgId,
          tenant_id: tenantId,
          mailbox_id: mb.id,
          channel: params.channel,
          external_message_id: params.externalMessageId,
          sender_address: params.senderAddress,
          subject: params.subject,
          body_text: params.bodyText,
          raw_key: rawKey,
          received_at: new Date(),
        },
      });
    });

    await this.understandQueue.add(
      'understand.classify',
      { tenantId, entityId: msgId, requestId: crypto.randomUUID() },
      { ...DEFAULT_JOB_OPTS, jobId: `classify:${tenantId}:${msgId}` },
    );

    return { ok: true, messageId: msgId, tenantId };
  }

  /** Phase 2 Microsoft 365 Graph change notification (§11.6) */
  @Public()
  @Post('graph')
  @HttpCode(200)
  async graphWebhook(
    @Query('validationToken') validationToken: string | undefined,
    @Body()
    payload: {
      value?: Array<{ clientState?: string; subscriptionId?: string; resourceData?: { id?: string; from?: string; subject?: string; body?: string } }>;
    },
  ) {
    if (validationToken) return validationToken;
    const item = payload.value?.[0];
    const expectedState = getConfig().GRAPH_WEBHOOK_CLIENT_STATE;
    if (expectedState && (!item?.clientState || !constantTimeEqual(expectedState, item.clientState))) {
      throw new AppError('UNAUTHENTICATED', 'Invalid Graph clientState', HttpStatus.UNAUTHORIZED);
    }
    if (!item?.subscriptionId || !item.resourceData?.body) return { ok: true };
    return this.ingestExternalTextMessage({
      provider: 'graph',
      externalKey: item.subscriptionId,
      channel: 'GRAPH',
      externalMessageId: item.resourceData.id ?? crypto.randomUUID(),
      senderAddress: item.resourceData.from ?? 'buyer@unknown.invalid',
      subject: item.resourceData.subject ?? 'Microsoft 365 Message',
      bodyText: item.resourceData.body,
    });
  }

  /** Phase 3 Gmail Pub/Sub notification (§11.7) */
  @Public()
  @Post('gmail')
  @HttpCode(200)
  async gmailWebhook(
    @Body() payload: { emailAddress?: string; messageId?: string; from?: string; subject?: string; body?: string },
  ) {
    if (!payload.emailAddress || !payload.body) return { ok: true };
    return this.ingestExternalTextMessage({
      provider: 'gmail',
      externalKey: payload.emailAddress,
      channel: 'GMAIL',
      externalMessageId: payload.messageId ?? crypto.randomUUID(),
      senderAddress: payload.from ?? 'buyer@unknown.invalid',
      subject: payload.subject ?? 'Gmail Message',
      bodyText: payload.body,
    });
  }

  /** Phase 3 Meta WhatsApp Cloud API verification + inbound message (§11.8) */
  @Public()
  @Get('meta')
  verifyMeta(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ) {
    const expected = getConfig().META_VERIFY_TOKEN;
    if (mode === 'subscribe' && token && (!expected || constantTimeEqual(expected, token))) {
      return challenge;
    }
    throw new AppError('FORBIDDEN', 'Invalid Meta verification challenge', HttpStatus.FORBIDDEN);
  }

  @Public()
  @Post('meta')
  @HttpCode(200)
  async metaWebhook(
    @Headers('x-hub-signature-256') hubSig: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body()
    payload: {
      entry?: Array<{
        changes?: Array<{
          value?: {
            metadata?: { phone_number_id?: string };
            messages?: Array<{ id: string; from: string; text?: { body?: string } }>;
          };
        }>;
      }>;
    },
  ) {
    const appSecret = getConfig().META_APP_SECRET;
    if (appSecret) {
      const raw = req.rawBody ?? Buffer.from(JSON.stringify(payload ?? {}));
      const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(raw).digest('hex')}`;
      if (!hubSig || !constantTimeEqual(expected, hubSig)) {
        throw new AppError('UNAUTHENTICATED', 'Invalid Meta signature', HttpStatus.UNAUTHORIZED);
      }
    }
    const val = payload.entry?.[0]?.changes?.[0]?.value;
    const phoneNumberId = val?.metadata?.phone_number_id;
    const msg = val?.messages?.[0];
    if (!phoneNumberId || !msg?.text?.body) return { ok: true };

    return this.ingestExternalTextMessage({
      provider: 'meta',
      externalKey: phoneNumberId,
      channel: 'META_WHATSAPP',
      externalMessageId: msg.id,
      senderAddress: msg.from,
      subject: `WhatsApp from ${msg.from}`,
      bodyText: msg.text.body,
    });
  }

  /** Phase 3 Twilio SMS webhook (§11.8) */
  @Public()
  @Post('sms')
  @HttpCode(200)
  async smsWebhook(@Body() payload: { To?: string; From?: string; MessageSid?: string; Body?: string }) {
    if (!payload.To || !payload.Body) return { ok: true };
    return this.ingestExternalTextMessage({
      provider: 'sms',
      externalKey: payload.To,
      channel: 'SMS',
      externalMessageId: payload.MessageSid ?? crypto.randomUUID(),
      senderAddress: payload.From ?? 'unknown',
      subject: `SMS from ${payload.From ?? 'unknown'}`,
      bodyText: payload.Body,
    });
  }
}

