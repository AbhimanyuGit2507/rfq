import { Injectable } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { getConfig } from '../../common/config.js';
import { logJson } from '../../common/logger.js';
import { systemMail } from './system-mail.js';

/** Mail from Counterdesk itself, to the people who use it. Quotes go from the rep's own mailbox instead. */
@Injectable()
export class SystemMailService {
  private transport?: Transporter;

  get configured(): boolean {
    return Boolean(getConfig().SMTP_URL);
  }

  /** False when it was not handed over, so the caller can show the link instead. */
  async send(to: string, subject: string, body: { text: string; html: string }, options: { replyTo?: string } = {}): Promise<boolean> {
    if (!this.configured) return false;
    const cfg = getConfig();
    this.transport ??= nodemailer.createTransport(cfg.SMTP_URL, { from: cfg.MAIL_FROM });
    try {
      await this.transport.sendMail({ to, subject, ...body, ...options });
      return true;
    } catch (err) {
      logJson('error', 'A system email was not sent', { subject, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  invite(to: string, p: { name: string; workspace: string; url: string; expiresAt: Date }): Promise<boolean> {
    return this.send(
      to,
      `Your sign-in for ${p.workspace} on Counterdesk`,
      systemMail({
        title: `Welcome to ${p.workspace}`,
        lines: [`Hello ${p.name},`, `You now have a sign-in for ${p.workspace} on Counterdesk. Choose your password to start.`],
        button: { label: 'Choose your password', url: p.url },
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
