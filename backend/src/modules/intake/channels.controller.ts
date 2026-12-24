import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Body, Controller, Get, Header, Headers, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Queue } from 'bullmq';
import { getConfig } from '../../common/config.js';
import { Public } from '../auth/auth.guard.js';
import { PlatformService } from '../platform/platform.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { inTurn } from '../understanding/turns.js';
import { verifyWebhook } from './webhook-auth.js';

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

    // Providers deliver again after an error or a timeout. The message is then already saved, and
    // what may be missing is only its place in the queue.
    const known = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.message.findFirst({
        where: { channel: params.channel, external_message_id: params.externalMessageId },
        include: { rfqs: { select: { id: true } } },
      }),
    );
    if (known) {
      if (known.rfqs.length === 0) await this.enqueueClassify(tenantId, known.id);
      return { ok: true, messageId: known.id, tenantId, duplicate: true };
    }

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

    await this.enqueueClassify(tenantId, msgId);
    return { ok: true, messageId: msgId, tenantId };
  }

  private async enqueueClassify(tenantId: string, messageId: string): Promise<void> {
    await this.understandQueue.add(
      'understand.classify',
      { tenantId, entityId: messageId, requestId: crypto.randomUUID() },
      await inTurn(this.tenancy, tenantId, `classify:${tenantId}:${messageId}`, { messageId }),
    );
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
    @Res({ passthrough: true }) res: Response,
  ) {
    if (validationToken) {
      // Echoed to whoever asks, so it must never be served as HTML.
      res.type('text/plain');
      return validationToken;
    }
    // Checked for the whole batch first, so a batch is either taken or refused.
    const expected = getConfig().GRAPH_WEBHOOK_CLIENT_STATE;
    const items = payload?.value ?? [];
    for (const item of items.length > 0 ? items : [undefined]) {
      verifyWebhook('Graph', expected, item?.clientState, (state) => state);
    }
    for (const item of items) {
      if (!item.subscriptionId || !item.resourceData?.body) continue;
      await this.ingestExternalTextMessage({
        provider: 'graph',
        externalKey: item.subscriptionId,
        channel: 'GRAPH',
        externalMessageId: item.resourceData.id ?? crypto.randomUUID(),
        senderAddress: item.resourceData.from ?? 'buyer@unknown.invalid',
        subject: item.resourceData.subject ?? 'Microsoft 365 Message',
        bodyText: item.resourceData.body,
      });
    }
    return { ok: true };
  }

  /** Phase 3 Gmail Pub/Sub notification (§11.7) */
  @Public()
  @Post('gmail')
  @HttpCode(200)
  async gmailWebhook(
    @Query('token') token: string | undefined,
    @Body() payload: { emailAddress?: string; messageId?: string; from?: string; subject?: string; body?: string },
  ) {
    verifyWebhook('Gmail', getConfig().GMAIL_WEBHOOK_TOKEN, token, (expected) => expected);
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
  @Header('Content-Type', 'text/plain')
  verifyMeta(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ) {
    verifyWebhook('Meta', getConfig().META_VERIFY_TOKEN, mode === 'subscribe' ? token : undefined, (t) => t);
    return challenge;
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
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(payload ?? {}));
    verifyWebhook(
      'Meta',
      getConfig().META_APP_SECRET,
      hubSig,
      (secret) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`,
    );
    for (const { value } of (payload.entry ?? []).flatMap((e) => e.changes ?? [])) {
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      for (const msg of value.messages ?? []) {
        if (!msg.text?.body) continue;
        await this.ingestExternalTextMessage({
          provider: 'meta',
          externalKey: phoneNumberId,
          channel: 'META_WHATSAPP',
          externalMessageId: msg.id,
          senderAddress: msg.from,
          subject: `WhatsApp from ${msg.from}`,
          bodyText: msg.text.body,
        });
      }
    }
    return { ok: true };
  }

  /** Phase 3 Twilio SMS webhook (§11.8) */
  @Public()
  @Post('sms')
  @HttpCode(200)
  async smsWebhook(
    @Headers('x-twilio-signature') signature: string | undefined,
    @Req() req: Request,
    @Body() payload: { To?: string; From?: string; MessageSid?: string; Body?: string },
  ) {
    const cfg = getConfig();
    // Twilio signs the public URL followed by every form field, sorted by name.
    const fields = Object.entries(payload ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
    const signed = `${cfg.APP_BASE_URL.replace(/\/$/, '')}${req.originalUrl}${fields.map(([k, v]) => `${k}${v}`).join('')}`;
    verifyWebhook('SMS', cfg.TWILIO_AUTH_TOKEN, signature, (secret) =>
      crypto.createHmac('sha1', secret).update(signed).digest('base64'),
    );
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

