import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { UpdatesService, type UpdateText } from './updates.service.js';

export const SEND_UPDATES = 'updates.send';
/** The queue has other work as well. What is left goes on with the next round, five minutes after the last. */
const ROUND_MS = 4 * 60_000;
const LOCK = 36_045;
/** An address that cannot take mail for this long does not keep the update open. */
const GIVE_UP_HOURS = 24;

interface Current extends UpdateText {
  id: string;
  isOld: boolean;
}

const busy = () => new AppError('INVALID_TRANSITION', 'Another update is being sent. Wait until it is done.', HttpStatus.CONFLICT);

/** Sends an update to everyone who confirmed, one by one and never twice, also after a crash in the middle. */
@Injectable()
export class UpdatesSender {
  constructor(
    private readonly platform: PlatformService,
    private readonly mail: SystemMailService,
    private readonly updates: UpdatesService,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {}

  async start(operatorId: string, u: UpdateText): Promise<{ id: string }> {
    this.mustBeOpen();
    const { rows } = await this.platform
      .getPgPool()
      .query<{ id: string }>(
        `INSERT INTO platform.updates (subject, body, link_label, link_url, created_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
        [u.subject, u.body, u.linkLabel || null, u.linkUrl || null, operatorId],
      );
    if (!rows[0]) throw busy();
    await this.wake();
    return rows[0];
  }

  async sendTest(to: string, u: UpdateText): Promise<void> {
    this.mustBeOpen();
    const { body, headers } = this.updates.message(u);
    const result = await this.mail.sendBulk(to, `Test: ${u.subject}`, body, headers);
    if (result.is !== 'sent') throw new AppError('INTERNAL', `The test was not sent. ${result.why}`, HttpStatus.BAD_GATEWAY);
  }

  async stop(id: string): Promise<boolean> {
    return this.set(id, 'stopped', 'sending', 'Stopped by hand');
  }

  /** For everyone who has not got it yet. */
  async resume(id: string): Promise<boolean> {
    this.mustBeOpen();
    try {
      if (!(await this.set(id, 'sending', 'stopped', null))) return false;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw busy();
      throw err;
    }
    await this.wake();
    return true;
  }

  /** Goes on with the update that is being sent, if there is one. */
  async run(): Promise<void> {
    if (!this.updates.isOpen) return;
    const client = await this.platform.getPgPool().connect();
    try {
      // One server at a time, so that nobody finishes it while the other still has an address in hand.
      await client.query('SELECT pg_advisory_lock($1)', [LOCK]);
      try {
        await this.round();
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
      }
    } finally {
      client.release();
    }
  }

  private async round(): Promise<void> {
    const db = this.platform.getPgPool();
    const current = (await db.query<Current>(`SELECT id, subject, body, link_label AS "linkLabel", link_url AS "linkUrl", created_at < now() - make_interval(hours => $1) AS "isOld" FROM platform.updates WHERE status = 'sending'`, [GIVE_UP_HOURS])).rows[0];
    if (!current) return;
    const until = Date.now() + ROUND_MS;
    const pause = 1000 / getConfig().MAIL_PER_SECOND;
    /** Whose own mailbox cannot take it now. The others do not wait for them. */
    const postponed: string[] = [];
    let waitsFor = '';
    while (Date.now() < until) {
      const next = await this.claim(current.id, postponed);
      if (!next && postponed.length) return this.waiting(current.id, waitsFor);
      if (!next) {
        // Also reached when somebody stopped it meanwhile, and then this changes nothing.
        await this.set(current.id, 'sent', 'sending', null);
        return;
      }
      const { body, headers } = this.updates.message(current, next.leave_key);
      const result = await this.mail.sendBulk(next.email_norm, current.subject, body, headers);
      if (result.is === 'sent') {
        await db.query('UPDATE platform.update_sends SET sent = true WHERE update_id = $1 AND subscriber_id = $2', [current.id, next.id]);
        await db.query('UPDATE platform.updates SET sent = sent + 1 WHERE id = $1', [current.id]);
      } else {
        const why = result.why.replaceAll(next.email_norm, 'the address').slice(0, 400);
        if (result.is === 'refused' || result.is === 'unknown' || (result.is === 'postponed' && current.isOld)) {
          await db.query('UPDATE platform.updates SET failed = failed + 1 WHERE id = $1', [current.id]);
          logJson('warn', 'An update was not sent to one address', { updateId: current.id, why });
          if (result.is === 'unknown') return;
        } else {
          // It surely did not go out, so this person is still to get it.
          await db.query('DELETE FROM platform.update_sends WHERE update_id = $1 AND subscriber_id = $2', [current.id, next.id]);
          logJson('warn', 'An update waits', { updateId: current.id, why });
          if (result.is === 'stopped') return void (await this.set(current.id, 'stopped', 'sending', why));
          if (result.is === 'later') return this.waiting(current.id, why);
          postponed.push(next.id);
          waitsFor = why;
        }
      }
      await new Promise((r) => setTimeout(r, pause));
    }
  }

  /** Written down before it is sent: after a crash one person may miss it, and nobody gets it twice. */
  private async claim(updateId: string, except: string[]) {
    const { rows } = await this.platform.getPgPool().query<{ id: string; email_norm: string; leave_key: string }>(
      `WITH next AS (
         SELECT s.id, s.email_norm, s.leave_key FROM platform.updates u JOIN platform.update_subscribers s ON s.status = 'confirmed' AND s.confirmed_at <= u.created_at
         WHERE u.id = $1 AND u.status = 'sending' AND s.id <> ALL($2::uuid[])
           AND NOT EXISTS (SELECT 1 FROM platform.update_sends d WHERE d.update_id = u.id AND d.subscriber_id = s.id)
           AND NOT EXISTS (SELECT 1 FROM platform.email_blocks b WHERE b.email_hash = sha256(convert_to(s.email_norm, 'UTF8')))
         LIMIT 1
       ), taken AS (INSERT INTO platform.update_sends (update_id, subscriber_id) SELECT $1, id FROM next)
       SELECT * FROM next`,
      [updateId, except],
    );
    return rows[0];
  }

  /** Still being sent, and whoever looks at it sees what it waits for. */
  private async waiting(id: string, why: string): Promise<void> {
    await this.set(id, 'sending', 'sending', `Waiting, tried again within minutes. ${why}`);
  }

  private async set(id: string, to: 'sending' | 'sent' | 'stopped', from: 'sending' | 'stopped', why: string | null): Promise<boolean> {
    const { rowCount } = await this.platform
      .getPgPool()
      .query(`UPDATE platform.updates SET status = $2, stopped_why = $4, finished_at = CASE WHEN $2 = 'sending' THEN NULL ELSE now() END WHERE id = $1 AND status = $3`, [id, to, from, why]);
    return Boolean(rowCount);
  }

  private mustBeOpen(): void {
    const missing = this.updates.missing();
    if (missing.length) throw new AppError('INVALID_TRANSITION', `Updates cannot be sent yet. The server still needs: ${missing.join(', ')}.`, HttpStatus.CONFLICT);
  }

  private async wake(): Promise<void> {
    await this.queue.add(SEND_UPDATES, {}, { removeOnComplete: true, removeOnFail: 20 });
  }
}
