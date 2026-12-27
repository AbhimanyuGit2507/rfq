import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { Injectable } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { ROLE_WORDS, type UserRole } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { EmailBlocks } from './email-blocks.service.js';
import { systemMail } from './system-mail.js';

type Body = { text: string; html: string };

/**
 * What became of one of many: sent, not possible for this address, not possible for it now, try the rest later, or stop
 * because the mail account does not send at all. “unknown” is a connection that broke while sending, so it may have arrived.
 */
export type BulkResult = { is: 'sent' } | { is: 'refused' | 'postponed' | 'later' | 'stopped' | 'unknown'; why: string };

const LATER = /^(TooManyRequestsException|LimitExceededException|Throttling|ThrottlingException|InternalFailure|ServiceUnavailable)/;
/** Nothing can have been sent. ECONNECTION is not one of them: nodemailer also says so when the line goes dead after the text. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETLS', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT']);

export function bulkFailure(err: unknown): Exclude<BulkResult, { is: 'sent' }> {
  const e = err as { name?: string; code?: string; originalCode?: string; timeoutType?: string; command?: string; responseCode?: number; message?: string; $metadata?: { httpStatusCode?: number } };
  const why = e.message ?? String(err);
  const isAmazon = Boolean(e.$metadata?.httpStatusCode);
  if (LATER.test(e.name ?? '') || (e.$metadata?.httpStatusCode ?? 0) >= 500) return { is: 'later', why };
  if (isAmazon) return e.name === 'BadRequestException' ? { is: 'refused', why } : { is: 'stopped', why: `Amazon SES does not send: ${e.name}. ${why}` };
  if ([e.code, e.originalCode, e.timeoutType].some((c) => NOT_CONNECTED.has(c ?? ''))) return { is: 'later', why };
  if (e.responseCode) {
    const isAboutAddress = e.code === 'EENVELOPE' && e.command === 'RCPT TO';
    if (e.responseCode < 500) return { is: isAboutAddress ? 'postponed' : 'later', why };
    return isAboutAddress ? { is: 'refused', why } : { is: 'stopped', why: `The mail server refused: ${why}` };
  }
  if (e.code === 'EAUTH') return { is: 'stopped', why: `The mail server refused the sign-in: ${why}` };
  return { is: 'unknown', why };
}

/** Mail from Counterdesk itself, to the people who use it. Quotes go from the rep's own mailbox instead. */
@Injectable()
export class SystemMailService {
  private transport?: Transporter;
  private bulk?: Transporter;

  constructor(private readonly blocks: EmailBlocks) {}

  get configured(): boolean {
    const cfg = getConfig();
    return Boolean(cfg.SES_REGION || cfg.SMTP_URL);
  }

  /**
   * False when it was not handed over, so the caller can show the link instead. `isNotice` marks what nobody asked for
   * just now: it does not go to an address that is known not to work, or whose owner called us spam.
   */
  async send(to: string, subject: string, body: Body, options: { replyTo?: string; isNotice?: boolean } = {}): Promise<boolean> {
    if (!this.configured) return false;
    const { isNotice, ...rest } = options;
    try {
      if (isNotice && (await this.blocks.isBlocked(to))) return false;
      this.transport ??= this.open(3);
      await this.transport.sendMail({ to, subject, ...body, ...rest, ...this.forAmazon() });
      return true;
    } catch (err) {
      logJson('error', 'A system email was not sent', { subject, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** One of many that are the same. Tried once, because the caller keeps count and a second one would be noticed. */
  async sendBulk(to: string, subject: string, body: Body, headers: Record<string, string>): Promise<BulkResult> {
    const cfg = getConfig();
    this.bulk ??= this.open(1);
    try {
      await this.bulk.sendMail({ from: cfg.UPDATES_FROM || cfg.MAIL_FROM, to, subject, ...body, headers, ...this.forAmazon() });
      return { is: 'sent' };
    } catch (err) {
      return bulkFailure(err);
    }
  }

  private open(maxAttempts: number): Transporter {
    const cfg = getConfig();
    if (!cfg.SES_REGION) return nodemailer.createTransport(cfg.SMTP_URL, { from: cfg.MAIL_FROM });
    const sesClient = new SESv2Client({
      region: cfg.SES_REGION,
      maxAttempts,
      ...(cfg.SES_ACCESS_KEY_ID ? { credentials: { accessKeyId: cfg.SES_ACCESS_KEY_ID, secretAccessKey: cfg.SES_SECRET_ACCESS_KEY } } : {}),
    });
    return nodemailer.createTransport({ SES: { sesClient, SendEmailCommand } }, { from: cfg.MAIL_FROM });
  }

  private forAmazon(): object {
    const { SES_REGION, SES_CONFIGURATION_SET } = getConfig();
    return SES_REGION && SES_CONFIGURATION_SET ? { ses: { ConfigurationSetName: SES_CONFIGURATION_SET } } : {};
  }

  invite(to: string, p: { name: string; workspace: string; by?: string; role: UserRole; url: string; expiresAt: Date }): Promise<boolean> {
    return this.send(
      to,
      p.by ? `${p.by} invited you to ${p.workspace} on Counterdesk` : `Your sign-in for ${p.workspace} on Counterdesk`,
      systemMail({
        title: `Join ${p.workspace}`,
        lines: [
          `Hello ${p.name},`,
          p.by ? `${p.by} has invited you to ${p.workspace} on Counterdesk, where buyers’ requests become quotes.` : `The Counterdesk workspace of ${p.workspace} is ready.`,
          `You join as: ${ROLE_WORDS[p.role].name}. ${ROLE_WORDS[p.role].can}`,
        ],
        button: { label: 'Join', url: p.url },
        after: `The link works once, until ${p.expiresAt.toUTCString()}.`,
      }),
    );
  }

  newPassword(to: string, p: { url: string; expiresAt: Date }): Promise<boolean> {
    return this.send(
      to,
      'Choose a new Counterdesk password',
      systemMail({
        title: 'Choose a new password',
        lines: ['Someone, probably you, asked for a new password.'],
        button: { label: 'Choose a new password', url: p.url },
        after: `The link works once, until ${p.expiresAt.toUTCString()}. If it was not you, do nothing: your password stays as it is.`,
      }),
    );
  }
}
