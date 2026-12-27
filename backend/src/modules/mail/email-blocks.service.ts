import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PlatformService } from '../platform/platform.service.js';

export const normalEmail = (email: string): string => email.trim().toLowerCase();
const hashOf = (email: string): Buffer => crypto.createHash('sha256').update(normalEmail(email)).digest();

/** Addresses that do not exist, and people who reported our mail as spam. Writing to them again harms delivery for everyone. */
@Injectable()
export class EmailBlocks {
  constructor(private readonly platform: PlatformService) {}

  async block(email: string, reason: 'bounced' | 'complained'): Promise<void> {
    const db = this.platform.getPgPool();
    // A complaint weighs more than a bounce and is not replaced by one.
    await db.query(
      `INSERT INTO platform.email_blocks (email_hash, reason) VALUES ($1, $2)
       ON CONFLICT (email_hash) DO UPDATE SET at = now(), reason = CASE WHEN email_blocks.reason = 'complained' THEN 'complained' ELSE excluded.reason END`,
      [hashOf(email), reason],
    );
    if (reason === 'complained') {
      await db.query(`UPDATE platform.update_subscribers SET status = 'left', left_at = now(), confirm_hash = NULL WHERE email_norm = $1 AND status <> 'left'`, [normalEmail(email)]);
    }
  }

  /** Something arrived there, so the address works after all. */
  async arrived(email: string): Promise<void> {
    await this.platform.getPgPool().query(`DELETE FROM platform.email_blocks WHERE email_hash = $1 AND reason = 'bounced'`, [hashOf(email)]);
  }

  async isBlocked(email: string): Promise<boolean> {
    return Boolean((await this.platform.getPgPool().query('SELECT 1 FROM platform.email_blocks WHERE email_hash = $1', [hashOf(email)])).rowCount);
  }

  /** Those of the given addresses that do not exist. */
  async bouncedOf(emails: string[]): Promise<Set<string>> {
    const byHash = new Map(emails.map((e) => [hashOf(e).toString('hex'), e]));
    const { rows } = await this.platform.getPgPool().query<{ h: string }>(
      `SELECT encode(email_hash, 'hex') AS h FROM platform.email_blocks WHERE reason = 'bounced' AND email_hash = ANY ($1::bytea[])`,
      [emails.map(hashOf)],
    );
    return new Set(rows.map((r) => byHash.get(r.h)!));
  }
}
