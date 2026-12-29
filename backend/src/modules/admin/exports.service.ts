import crypto from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ZipArchive } from 'archiver';
import type { Queue } from 'bullmq';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';

const HOUR = 60 * 60_000;
const LINK_LIFE = 24 * HOUR;
/** An export that has not finished by then was interrupted. */
const STUCK_AFTER = 6 * HOUR;
const ROWS_AT_ONCE = 1_000;

/**
 * Tables left out, and why. Every other table with a tenant is exported, so a table added later is
 * included unless someone decides otherwise here.
 */
export const NOT_EXPORTED: Readonly<Record<string, string>> = {
  catalog_item_meanings: 'what the search by meaning keeps for each item, made from the item itself',
  llm_calls: 'records of calls to the language model',
  stage_runs: 'steps of the automatic reading, repeated in the requests',
  message_fingerprints: 'marks for finding duplicate emails',
  sync_cursors: 'positions of the accounting sync',
  quote_sequences: 'the counter for quote numbers',
  erp_documents: 'the copy of invoices, bills and orders, which are in your accounting system',
  erp_document_lines: 'the lines of that copy',
  copilot_conversations: 'conversations with the assistant, which only the person who had them can see',
  copilot_messages: 'the messages in them',
  assistant_actions: 'changes proposed in them; what was confirmed is in the log',
  exports: 'earlier downloads',
};

/** One value of a CSV file. Text a spreadsheet would run as a formula gets a leading apostrophe. */
export function csvCell(value: string | null): string {
  if (value === null) return '';
  const safe = /^[=@\t\r]/.test(value) || /^[+-](?!\d+(\.\d+)?$)/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const fileName = (raw: string) => raw.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(-120) || 'file';

@Injectable()
export class ExportsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @InjectQueue(QUEUES.EXPORT) private readonly queue: Queue,
  ) {}

  /** Asks for an export. While one is being made, that one is returned. */
  async request(tenantId: string, requestedBy: string): Promise<{ exportId: string; status: string }> {
    const job = await this.tenancy.withTenant(tenantId, async (tx) => {
      const running = await tx.exportJob.findFirst({
        where: { status: { in: ['pending', 'processing'] }, created_at: { gt: new Date(Date.now() - STUCK_AFTER) } },
      });
      if (running) return running;
      const created = await tx.exportJob.create({ data: { tenant_id: tenantId, requested_by: requestedBy, status: 'pending' } });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: requestedBy,
        action: 'export.created',
        entity: 'export',
        entityId: created.id,
      });
      return created;
    });
    await this.queue.add(
      'export.build',
      { tenantId, exportId: job.id },
      { jobId: `export-${job.id}`, removeOnComplete: true, removeOnFail: true },
    );
    return { exportId: job.id, status: job.status };
  }

  async latest(tenantId: string) {
    const job = await this.tenancy.withTenant(tenantId, (tx) => tx.exportJob.findFirst({ orderBy: { created_at: 'desc' }, select: { id: true } }));
    return job && this.get(tenantId, job.id);
  }

  async get(tenantId: string, id: string) {
    const job = await this.tenancy.withTenant(tenantId, (tx) => tx.exportJob.findUnique({ where: { id } }));
    if (!job) throw new AppError('NOT_FOUND', 'Export not found', HttpStatus.NOT_FOUND);
    const left = Math.floor(((job.expires_at?.getTime() ?? 0) - Date.now()) / 1000);
    const ready = job.status === 'completed' && job.file_key !== null && left > 0;
    return {
      exportId: job.id,
      status: job.status,
      expiresAt: job.expires_at,
      downloadUrl: ready ? await this.storage.getPresignedGetUrl(job.file_key!, left) : null,
    };
  }

  async build(tenantId: string, exportId: string): Promise<void> {
    const claimed = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.exportJob.updateMany({ where: { id: exportId, status: 'pending' }, data: { status: 'processing', updated_at: new Date() } }),
    );
    if (claimed.count === 0) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'export-'));
    try {
      const file = path.join(dir, 'export.zip');
      await this.writeZip(tenantId, file);
      const key = `exports/${tenantId}/${crypto.randomUUID()}.zip`;
      await this.storage.putFile(key, file, 'application/zip');
      await this.finish(tenantId, exportId, { status: 'completed', file_key: key, expires_at: new Date(Date.now() + LINK_LIFE) });
    } catch (err) {
      await this.finish(tenantId, exportId, { status: 'failed' });
      throw err;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async finish(tenantId: string, id: string, data: Prisma.ExportJobUpdateManyMutationInput): Promise<void> {
    await this.tenancy.withTenant(tenantId, (tx) =>
      tx.exportJob.updateMany({ where: { id }, data: { ...data, updated_at: new Date() } }),
    );
  }

  private async writeZip(tenantId: string, file: string): Promise<void> {
    const zip = new ZipArchive({ zlib: { level: 6 } });
    const out = createWriteStream(file);
    const written = once(out, 'close');
    const failed = new Promise<never>((_, reject) => {
      zip.on('error', reject);
      out.on('error', reject);
    });
    failed.catch(() => undefined);
    zip.pipe(out);
    /** Waits until the entry is on disk, so only one file is open at a time. */
    const add = async (source: string | NodeJS.ReadableStream, name: string) => {
      const done = once(zip, 'entry');
      zip.append(source as string, { name });
      await Promise.race([done, failed]);
    };

    const tables = await this.tenancy.withTenant(tenantId, (tx) => this.exportedTables(tx));
    const counts: string[] = [];
    for (const { table, columns } of tables) {
      const name = `data/${table}.csv`;
      const rows = this.rowsOf(tenantId, table, columns);
      const { stream, count } = await this.toFile(path.join(path.dirname(file), `${table}.csv`), columns, rows);
      await add(stream, name);
      counts.push(`${name}: ${count} rows`);
    }

    const missing: string[] = [];
    let files = 0;
    for await (const f of this.originals(tenantId)) {
      const stream = await this.storage.getObjectStream(f.key);
      if (stream) {
        await add(stream, f.name);
        files++;
      } else {
        missing.push(f.name);
      }
    }

    await add(
      [
        'All data of this workspace.',
        `Made on ${new Date().toISOString()}. Times are in UTC.`,
        '',
        'data/       one CSV file per kind of record; amounts are exact',
        'emails/     the emails as they arrived',
        'attachments/ the files that came with them',
        'quotes/     the quotes as they were sent, as PDF',
        'documents/  documents added by your team',
        '',
        "A leading ' was put before text that a spreadsheet would run as a formula.",
        'Not included: passwords, access keys and codes, and',
        ...Object.values(NOT_EXPORTED).map((why) => `  - ${why}`),
        '',
        ...counts,
        `Original files: ${files}`,
        ...(missing.length ? ['', 'No longer in storage:', ...missing] : []),
        '',
      ].join('\n'),
      'README.txt',
    );
    await Promise.race([zip.finalize().then(() => written), failed]);
  }

  /** Every table with a tenant, without columns that hold keys, hashes or search data. */
  private async exportedTables(tx: TenantTx): Promise<Array<{ table: string; columns: string[] }>> {
    const rows = await tx.$queryRaw<Array<{ table: string; columns: string[] }>>`
      SELECT c.table_name::text AS "table", array_agg(c.column_name::text ORDER BY c.ordinal_position) AS columns
      FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND c.udt_name NOT IN ('bytea', 'vector', 'halfvec', 'tsvector')
        AND c.column_name !~ '(token|secret|password|text)_hash$|_enc$|_key$'
        AND EXISTS (
          SELECT 1 FROM information_schema.columns k
          WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'tenant_id'
        )
      GROUP BY c.table_name ORDER BY c.table_name
    `;
    return rows.filter((r) => !(r.table in NOT_EXPORTED));
  }

  /** Reads a table in parts through a database cursor. Every value comes as the database writes it, so no digit is lost. */
  private async eachPart(
    tenantId: string,
    query: Prisma.Sql,
    onPart: (rows: Array<Record<string, string | null>>) => Promise<void>,
  ): Promise<void> {
    await this.tenancy.withTenant(
      tenantId,
      async (tx) => {
        await tx.$executeRaw`SET LOCAL timezone = 'UTC'`;
        await tx.$executeRaw(Prisma.sql`DECLARE export_rows NO SCROLL CURSOR FOR ${query}`);
        for (;;) {
          const part = await tx.$queryRawUnsafe<Array<Record<string, string | null>>>(`FETCH ${ROWS_AT_ONCE} FROM export_rows`);
          if (part.length === 0) return;
          await onPart(part);
        }
      },
      { timeoutMs: HOUR },
    );
  }

  private rowsOf(tenantId: string, table: string, columns: string[]) {
    const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;
    const list = columns.map((c) => `${ident(c)}::text AS ${ident(c)}`).join(', ');
    // Names come from the database's own catalog, never from a request.
    const query = Prisma.raw(`SELECT ${list} FROM public.${ident(table)}`);
    return (onPart: (rows: Array<Record<string, string | null>>) => Promise<void>) => this.eachPart(tenantId, query, onPart);
  }

  private async toFile(file: string, columns: string[], rows: ReturnType<ExportsService['rowsOf']>) {
    const out = createWriteStream(file);
    let count = 0;
    out.write(`${columns.join(',')}\n`);
    await rows(async (part) => {
      count += part.length;
      if (!out.write(part.map((r) => `${columns.map((c) => csvCell(r[c] ?? null)).join(',')}\n`).join(''))) await once(out, 'drain');
    });
    out.end();
    await once(out, 'close');
    return { stream: createReadStream(file), count };
  }

  private async *originals(tenantId: string): AsyncIterable<{ key: string; name: string }> {
    const lists: Prisma.Sql[] = [
      Prisma.sql`SELECT raw_key AS key, 'emails/' || id || right(raw_key, strpos(reverse(raw_key), '.')) AS name FROM public.messages`,
      Prisma.sql`SELECT storage_key AS key, 'attachments/' || message_id || '/' || left(id::text, 8) || '-' AS name, filename AS file FROM public.attachments`,
      Prisma.sql`SELECT v.pdf_key AS key, 'quotes/' AS name, q.quote_number || '-v' || v.version || '.pdf' AS file
        FROM public.quote_versions v JOIN public.quotations q ON q.tenant_id = v.tenant_id AND q.id = v.quotation_id
        WHERE v.pdf_key IS NOT NULL`,
      Prisma.sql`SELECT storage_key AS key, 'documents/' || left(id::text, 8) || '-' AS name, title AS file
        FROM public.tenant_documents WHERE storage_key IS NOT NULL`,
    ];
    for (const query of lists) {
      const found: Array<{ key: string; name: string }> = [];
      await this.eachPart(tenantId, query, async (part) => {
        for (const r of part) found.push({ key: r.key!, name: `${r.name}${r.file ? fileName(r.file) : ''}` });
      });
      yield* found;
    }
  }

  /** Removes files whose link has expired, and closes exports that were interrupted. */
  async cleanUp(tenantId: string): Promise<void> {
    const now = new Date();
    const expired = await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.exportJob.updateMany({
        where: { status: { in: ['pending', 'processing'] }, created_at: { lt: new Date(now.getTime() - STUCK_AFTER) } },
        data: { status: 'failed', updated_at: now },
      });
      return tx.exportJob.findMany({ where: { file_key: { not: null }, expires_at: { lt: now } } });
    });
    for (const e of expired) {
      await this.storage.deleteObject(e.file_key!);
      await this.tenancy.withTenant(tenantId, (tx) => tx.exportJob.update({ where: { id: e.id }, data: { file_key: null } }));
    }
  }
}
