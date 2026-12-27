import { Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { Public } from '../auth/auth.guard.js';
import { EmailBlocks } from './email-blocks.service.js';
import { isAmazonCertificate, isAmazonSns, isSignedByAmazon, type SnsMessage } from './sns.js';

const text = z.string();
const MessageSchema = z.object({
  Type: text,
  MessageId: text,
  TopicArn: text,
  Message: text,
  Timestamp: text,
  SignatureVersion: text,
  Signature: text,
  SigningCertURL: text,
  Subject: text.optional(),
  SubscribeURL: text.optional(),
  Token: text.optional(),
});
const people = z.array(z.object({ emailAddress: z.string() }));
/** Amazon calls the kind “eventType” or “notificationType”, depending on how the events were set up. */
const EventSchema = z.object({
  eventType: text.optional(),
  notificationType: text.optional(),
  bounce: z.object({ bounceType: text, bouncedRecipients: people }).optional(),
  complaint: z.object({ complainedRecipients: people }).optional(),
  delivery: z.object({ recipients: z.array(text) }).optional(),
});

const refused = () => new AppError('FORBIDDEN', 'This message is not from our topic', HttpStatus.FORBIDDEN);

/** Amazon tells here what became of our mail: it arrived, the address does not exist, or somebody called it spam. */
@Controller('v1/webhooks/ses')
export class SesEventsController {
  private readonly certificates = new Map<string, Promise<string>>();

  constructor(private readonly blocks: EmailBlocks) {}

  @Public()
  @Post()
  @HttpCode(200)
  async receive(@Req() req: Request) {
    const topic = getConfig().SES_SNS_TOPIC_ARN;
    if (!topic) throw new AppError('NOT_FOUND', 'Not set up', HttpStatus.NOT_FOUND);
    const message = this.parse(MessageSchema, req.body);
    if (message.TopicArn !== topic || !(await this.isGenuine(message))) throw refused();

    if (message.Type === 'SubscriptionConfirmation') {
      if (!message.SubscribeURL || !isAmazonSns(message.SubscribeURL)) throw refused();
      await this.read(message.SubscribeURL);
      logJson('info', 'Amazon SNS now reports what becomes of our mail');
    } else if (message.Type === 'Notification') {
      await this.note(message.Message);
    }
    return { ok: true };
  }

  /** A certificate or a confirmation at Amazon. */
  async read(url: string): Promise<string> {
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Amazon SNS answered with ${res.status}`);
    return res.text();
  }

  private async isGenuine(m: SnsMessage): Promise<boolean> {
    if (!isAmazonCertificate(m.SigningCertURL)) return false;
    let certificate = this.certificates.get(m.SigningCertURL);
    if (!certificate) {
      // Amazon changes it about once a year. More than a few would be somebody making up addresses.
      if (this.certificates.size >= 10) this.certificates.clear();
      certificate = this.read(m.SigningCertURL);
      this.certificates.set(m.SigningCertURL, certificate);
      certificate.catch(() => this.certificates.delete(m.SigningCertURL));
    }
    return isSignedByAmazon(m, await certificate);
  }

  private async note(message: string): Promise<void> {
    let event: z.infer<typeof EventSchema>;
    try {
      event = EventSchema.parse(JSON.parse(message));
    } catch {
      // Amazon also sends a line of plain text when the events are set up.
      return logJson('info', 'Amazon SNS sent something that is no event about a mail');
    }
    const kind = event.eventType ?? event.notificationType;
    // A full mailbox or a server that is down passes, so only “Permanent” counts.
    if (kind === 'Bounce' && event.bounce?.bounceType === 'Permanent') {
      for (const r of event.bounce.bouncedRecipients) await this.blocks.block(r.emailAddress, 'bounced');
    } else if (kind === 'Complaint') {
      for (const r of event.complaint?.complainedRecipients ?? []) await this.blocks.block(r.emailAddress, 'complained');
    } else if (kind === 'Delivery') {
      for (const r of event.delivery?.recipients ?? []) await this.blocks.arrived(r);
    }
  }

  private parse<T>(schema: z.ZodType<T>, body: unknown): T {
    try {
      return schema.parse(typeof body === 'string' ? JSON.parse(body) : body);
    } catch {
      throw new AppError('VALIDATION_FAILED', 'This is not a message from Amazon SNS', HttpStatus.BAD_REQUEST);
    }
  }
}
