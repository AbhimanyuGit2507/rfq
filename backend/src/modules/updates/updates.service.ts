import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { UPDATES_WORDING } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { EmailBlocks, normalEmail } from '../mail/email-blocks.service.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';

export interface UpdateText {
  subject: string;
  body: string;
  linkLabel?: string | null;
  linkUrl?: string | null;
}

const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest();
const site = () => getConfig().WEB_BASE_URL.replace(/\/$/, '');
const NOBODY = '00000000-0000-0000-0000-000000000000';

/** Who gets product updates. Nobody does without having asked and confirmed it from their own mailbox. */
@Injectable()
export class UpdatesService {
  constructor(
    private readonly platform: PlatformService,
    private readonly mail: SystemMailService,
    private readonly blocks: EmailBlocks,
  ) {}

  /** What is still missing before an update may go out. US law wants the sender's postal address in each. */
  missing(): string[] {
    const cfg = getConfig();
    return [...(this.mail.configured ? [] : ['SES_REGION or SMTP_URL']), ...(cfg.COMPANY_NAME ? [] : ['COMPANY_NAME']), ...(cfg.COMPANY_ADDRESS ? [] : ['COMPANY_ADDRESS'])];
  }

  get isOpen(): boolean {
    return this.missing().length === 0;
  }

  /** The same for every address, so nobody can find out here who gets our updates. */
  async ask(address: string, source: 'website' | 'pilot' | 'account'): Promise<void> {
    if (!this.isOpen) throw new AppError('INVALID_TRANSITION', 'Product updates are not open yet', HttpStatus.CONFLICT);
    const email = normalEmail(address);
    if (await this.blocks.isBlocked(email)) return;
    const token = crypto.randomBytes(32).toString('hex');
    // One confirmation email a day for an address at most, so this cannot be used to flood somebody.
    const { rowCount } = await this.platform.getPgPool().query(
      `INSERT INTO platform.update_subscribers AS s (email_norm, source, wording, confirm_hash, confirm_sent_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (email_norm) DO UPDATE
         SET status = 'waiting', source = excluded.source, wording = excluded.wording, asked_at = now(), confirm_hash = excluded.confirm_hash, confirm_sent_at = now(), left_at = NULL
         WHERE s.status <> 'confirmed' AND (s.confirm_sent_at IS NULL OR s.confirm_sent_at < now() - interval '1 day' OR (excluded.source = 'account' AND s.status = 'left'))`,
      [email, source, UPDATES_WORDING, hashOf(token)],
    );
    if (!rowCount) return;
    // Not waited for: how long the answer takes would tell whether the address was new.
    void this.sendConfirmation(email, token);
  }

  private async sendConfirmation(email: string, token: string): Promise<void> {
    const sent = await this.mail.send(
      email,
      'Confirm product updates from Counterdesk',
      systemMail({
        title: 'Do you want product updates?',
        lines: ['Someone, probably you, asked for product updates from Counterdesk at this address. We send them only after you confirm.'],
        button: { label: 'Confirm', url: `${site()}/updates/confirm#${token}` },
        after: 'If it was not you, do nothing. You get no updates, and the address is deleted after 30 days.',
      }),
    );
    // Whoever got nothing may ask again right away.
    if (!sent) await this.platform.getPgPool().query('UPDATE platform.update_subscribers SET confirm_sent_at = NULL WHERE confirm_hash = $1', [hashOf(token)]);
  }

  async confirm(token: string): Promise<void> {
    const { rowCount } = await this.platform.getPgPool().query(
      `UPDATE platform.update_subscribers SET status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()) WHERE confirm_hash = $1 AND status IN ('waiting', 'confirmed')`,
      [hashOf(token)],
    );
    if (!rowCount) throw new AppError('NOT_FOUND', 'This link does not work any more. Ask for the updates again.', HttpStatus.GONE);
  }

  /** Never an error: whoever wants to stop has stopped. */
  async leave(by: { key: string } | { email: string }): Promise<void> {
    const [column, value] = 'key' in by ? ['leave_key', by.key] : ['email_norm', normalEmail(by.email)];
    await this.platform
      .getPgPool()
      .query(`UPDATE platform.update_subscribers SET status = 'left', left_at = now(), confirmed_at = NULL, confirm_hash = NULL WHERE ${column} = $1 AND status <> 'left'`, [value]);
  }

  async stateOf(email: string): Promise<'off' | 'waiting' | 'on'> {
    const { rows } = await this.platform.getPgPool().query<{ status: string }>('SELECT status FROM platform.update_subscribers WHERE email_norm = $1', [normalEmail(email)]);
    return rows[0]?.status === 'confirmed' ? 'on' : rows[0]?.status === 'waiting' ? 'waiting' : 'off';
  }

  /** Somebody asked us to forget them. */
  async forget(email: string): Promise<boolean> {
    return Boolean((await this.platform.getPgPool().query('DELETE FROM platform.update_subscribers WHERE email_norm = $1', [normalEmail(email)])).rowCount);
  }

  /** One update as it is mailed to one person. */
  message(u: UpdateText, leaveKey = NOBODY) {
    const cfg = getConfig();
    const body = systemMail({
      title: u.subject,
      lines: u.body.split(/\n\s*\n/).map((l) => l.trim()).filter(Boolean),
      ...(u.linkLabel && u.linkUrl ? { button: { label: u.linkLabel, url: u.linkUrl } } : {}),
      footer: {
        lines: ['You get this because you asked for product updates from Counterdesk.', `${cfg.COMPANY_NAME}, ${cfg.COMPANY_ADDRESS}`],
        leave: { label: 'Stop these emails', url: `${site()}/updates/leave#${leaveKey}` },
      },
    });
    return {
      body,
      // Mail programs show a button of their own for these two, and Gmail and Yahoo ask for them.
      headers: { 'List-Unsubscribe': `<${cfg.APP_BASE_URL.replace(/\/$/, '')}/v1/updates/leave/${leaveKey}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    };
  }

  async overview() {
    const db = this.platform.getPgPool();
    const [people, items] = await Promise.all([
      db.query<{ confirmed: number; waiting: number }>(
        `SELECT count(*) FILTER (WHERE status = 'confirmed' AND NOT EXISTS (SELECT 1 FROM platform.email_blocks b WHERE b.email_hash = sha256(convert_to(email_norm, 'UTF8'))))::int AS confirmed,
                count(*) FILTER (WHERE status = 'waiting')::int AS waiting
         FROM platform.update_subscribers`,
      ),
      db.query(
        `SELECT u.id, u.subject, u.body, u.link_label AS "linkLabel", u.link_url AS "linkUrl", u.status, u.stopped_why AS "stoppedWhy", u.sent, u.failed, u.created_at AS "createdAt", o.name AS "by"
         FROM platform.updates u LEFT JOIN platform.operators o ON o.id = u.created_by ORDER BY u.created_at DESC LIMIT 100`,
      ),
    ]);
    return { missing: this.missing(), ...people.rows[0]!, items: items.rows };
  }
}
