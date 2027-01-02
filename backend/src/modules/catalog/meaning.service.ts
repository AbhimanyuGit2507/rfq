import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import type { CatalogSearchRow } from './catalog.service.js';
import { formatPgVector } from './embedding.service.js';
import { ITEM_TEXT, inOrder, itemText } from './order.js';

export const READ_MEANINGS = 'catalog.meanings';

/** What `sidecar/app/meaning.py` calls its model. Vectors of another one do not compare with those kept here. */
const MODEL = 'embeddinggemma-2-q8';
/** Asked in one call. A text takes about a twentieth of a second. */
const LINES_AT_ONCE = 32;
/** Few, since the service lets lines go first and must still answer in time. */
const ITEMS_AT_ONCE = 16;
/** Items read before other work of the same queue gets its turn. */
const ITEMS_A_TURN = 512;
/** How many of the items nearest in meaning a search looks at. */
const NEAREST = 200;
/**
 * Something is always nearest. Measured on 240 real lines: 99 of 100 right items are within this distance, and for
 * trash liners a flat washer (0.39) and paper towels (0.32) are not.
 */
export const ALIKE = 0.3;

/** A batch takes a second or two, and longer while quotes go first. A service that hangs must not hold up the rest of the queue. */
const READ_TIMEOUT = 20_000;
/** Until so many items were read, those that were would be preferred to those that were not. */
const ENOUGH_READ = 0.95;
/** How long an answer to that holds. A catalog that is ready seldom stops being so. */
const READY_FOR = 10 * 60_000;
const NOT_READY_FOR = 5_000;

/** The service puts in order what search found, and finds by meaning, but nothing waits for it. */
class Away extends Error {}

/**
 * Finds items by what is meant, whatever words are used: "garbage bags" finds "Trash Can Liner". The model
 * runs on this server (ADR-050). It only finds. What an item is chosen by stays with the words and the rules.
 */
@Injectable()
export class MeaningService {
  private readonly readiness = new Map<string, { ready: boolean; until: number }>();

  constructor(
    private readonly tenancy: TenancyService,
    private readonly sidecar: SidecarClient,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {}

  private async ask(kind: 'line' | 'item', texts: string[], timeoutMs: number): Promise<string[]> {
    const said = await this.sidecar.meaning(kind, texts, timeoutMs);
    if (said.model !== MODEL) throw new Away(`The service has the model ${said.model}, not ${MODEL}`);
    return said.vectors.map(formatPgVector);
  }

  /** The meaning of each line, or null for the ones that must be searched without. */
  async ofLines(lines: readonly string[], timeoutMs = 15_000): Promise<Array<string | null>> {
    const texts = [...new Set(lines.map((l) => l.slice(0, ITEM_TEXT).trim()).filter(Boolean))];
    const known = new Map<string, string>();
    try {
      for (let i = 0; i < texts.length; i += LINES_AT_ONCE) {
        const part = texts.slice(i, i + LINES_AT_ONCE);
        const vectors = await this.ask('line', part, timeoutMs);
        part.forEach((t, k) => known.set(t, vectors[k]!));
      }
    } catch (err) {
      logJson('warn', 'Searched without the meaning', { lines: lines.length, err: (err as Error).message });
    }
    return lines.map((l) => known.get(l.slice(0, ITEM_TEXT).trim()) ?? null);
  }

  /** For finding items. Nothing is asked while those are still being read, since nothing would come of it. */
  async forSearch(tenantId: string, lines: readonly string[], timeoutMs?: number): Promise<Array<string | null>> {
    const ready = await this.tenancy.withTenant(tenantId, (tx) => this.isReady(tx, tenantId));
    return ready ? this.ofLines(lines, timeoutMs) : lines.map(() => null);
  }

  private async isReady(tx: TenantTx, tenantId: string): Promise<boolean> {
    const known = this.readiness.get(tenantId);
    if (known && known.until > Date.now()) return known.ready;
    const { items, read } = await this.progressIn(tx, tenantId);
    const ready = items > 0 && read >= items * ENOUGH_READ;
    this.readiness.set(tenantId, { ready, until: Date.now() + (ready ? READY_FOR : NOT_READY_FOR) });
    return ready;
  }

  /** The items nearest in meaning, the nearest first. None while the items are still being read. */
  async nearest(tx: TenantTx, tenantId: string, meaning: string): Promise<Array<{ id: string; distance: number }>> {
    if (!(await this.isReady(tx, tenantId))) return [];
    return tx.$queryRaw<Array<{ id: string; distance: number }>>`
      SELECT m.catalog_item_id AS id, m.meaning <=> ${meaning}::halfvec AS distance FROM public.catalog_item_meanings m
      JOIN public.catalog_items c ON c.tenant_id = m.tenant_id AND c.id = m.catalog_item_id AND c.is_active
      WHERE m.tenant_id = ${tenantId}::uuid AND m.model = ${MODEL}
      ORDER BY distance LIMIT ${NEAREST}`;
  }

  /** What a person searched for, best first. Without the service the order stays as it is. */
  async bestFirst(text: string, items: CatalogSearchRow[]): Promise<CatalogSearchRow[]> {
    if (items.length < 2) return items;
    try {
      const [scores] = await this.sidecar.likeness([{ text: text.slice(0, ITEM_TEXT), items: items.map(itemText) }]);
      const places = new Map(items.map((i) => [i.id, i.meaning_place]));
      return inOrder(items.map((item) => ({ catalogItemId: item.id, item })), scores!, places).map((o) => o.item);
    } catch (err) {
      logJson('warn', 'Search results were not put in order', { err: (err as Error).message });
      return items;
    }
  }

  /** After items were added or renamed. The hourly round finds what this misses. */
  async readSoon(tenantId: string): Promise<void> {
    await this.queue
      .add(READ_MEANINGS, { tenantId }, { jobId: `meanings-${tenantId}`, delay: 1_000, removeOnComplete: true, removeOnFail: true, attempts: 5, backoff: { type: 'exponential', delay: 30_000 } })
      .catch((err: unknown) => logJson('warn', 'The meaning of items is read later', { tenantId, err: (err as Error).message }));
  }

  private pending(tx: TenantTx, tenantId: string, limit: number) {
    return tx.$queryRaw<Array<{ id: string; text: string; hash: string }>>`
      SELECT t.id, t.text, md5(t.text) AS hash
      FROM (
        SELECT c.id, left(concat_ws(' ', c.name, nullif(c.description, c.name), c.brand), ${ITEM_TEXT}::int) AS text
        FROM public.catalog_items c WHERE c.tenant_id = ${tenantId}::uuid AND c.is_active
      ) t
      LEFT JOIN public.catalog_item_meanings m ON m.tenant_id = ${tenantId}::uuid AND m.catalog_item_id = t.id
      WHERE m.catalog_item_id IS NULL OR m.model <> ${MODEL} OR m.text_hash <> md5(t.text)
      LIMIT ${limit}`;
  }

  /** Reads the items that have no meaning yet, or another name than when they were read. True when some are left. */
  async readSome(tenantId: string): Promise<boolean> {
    const items = await this.tenancy.withTenant(tenantId, (tx) => this.pending(tx, tenantId, ITEMS_A_TURN));
    for (let i = 0; i < items.length; i += ITEMS_AT_ONCE) {
      const part = items.slice(i, i + ITEMS_AT_ONCE);
      const vectors = await this.ask('item', part.map((p) => p.text), READ_TIMEOUT);
      const rows = part.map((p, k) => ({ id: p.id, hash: p.hash, meaning: vectors[k] }));
      await this.tenancy.withTenant(tenantId, (tx) => tx.$executeRaw`
        INSERT INTO public.catalog_item_meanings (tenant_id, catalog_item_id, model, text_hash, meaning)
        SELECT ${tenantId}::uuid, r.id, ${MODEL}, r.hash, r.meaning::halfvec
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id uuid, hash text, meaning text)
        -- It may have been deleted while it was read.
        JOIN public.catalog_items c ON c.tenant_id = ${tenantId}::uuid AND c.id = r.id
        ON CONFLICT (tenant_id, catalog_item_id) DO UPDATE SET model = EXCLUDED.model, text_hash = EXCLUDED.text_hash, meaning = EXCLUDED.meaning`);
    }
    return items.length === ITEMS_A_TURN;
  }

  /** Once an hour: whatever was not asked for, for example because the queue was away. */
  async readLeftOver(tenantId: string): Promise<void> {
    const [one] = await this.tenancy.withTenant(tenantId, (tx) => this.pending(tx, tenantId, 1));
    if (one) await this.readSoon(tenantId);
    await this.readDocuments(tenantId);
  }

  /** How far it is, for people to see. */
  progress(tenantId: string): Promise<{ items: number; read: number }> {
    return this.tenancy.withTenant(tenantId, (tx) => this.progressIn(tx, tenantId));
  }

  private async progressIn(tx: TenantTx, tenantId: string): Promise<{ items: number; read: number }> {
    const [row] = await tx.$queryRaw<Array<{ items: number; read: number }>>`
      SELECT count(*)::int AS items, count(m.catalog_item_id)::int AS read
      FROM public.catalog_items c
      LEFT JOIN public.catalog_item_meanings m ON m.tenant_id = c.tenant_id AND m.catalog_item_id = c.id AND m.model = ${MODEL}
      WHERE c.tenant_id = ${tenantId}::uuid AND c.is_active`;
    return row!;
  }

  /** The passages of the company's own texts that have no meaning yet. */
  async readDocuments(tenantId: string): Promise<void> {
    for (;;) {
      const chunks = await this.tenancy.withTenant(tenantId, (tx) => tx.$queryRaw<Array<{ id: string; content: string }>>`
        SELECT id, content FROM public.tenant_document_chunks WHERE meaning IS NULL OR meaning_model <> ${MODEL} ORDER BY id LIMIT ${LINES_AT_ONCE}`);
      if (chunks.length === 0) return;
      const vectors = await this.ask('item', chunks.map((c) => c.content), READ_TIMEOUT);
      const rows = chunks.map((c, k) => ({ id: c.id, meaning: vectors[k] }));
      await this.tenancy.withTenant(tenantId, (tx) => tx.$executeRaw`
        UPDATE public.tenant_document_chunks c SET meaning = r.meaning::halfvec, meaning_model = ${MODEL}
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id uuid, meaning text) WHERE c.id = r.id`);
    }
  }

  /** The passages that answer a question, by their words and by what they mean. */
  async passages(tenantId: string, question: string, spelling: string): Promise<Array<{ title: string; content: string }>> {
    const [meaning] = await this.ofLines([question]);
    return this.tenancy.withTenant(tenantId, (tx) => tx.$queryRaw<Array<{ title: string; content: string }>>`
      WITH c AS (SELECT id, document_id, content, embedding, meaning FROM public.tenant_document_chunks),
      ranked AS (
        (SELECT id, 1.0 AS weight, row_number() OVER (ORDER BY embedding <=> ${spelling}::vector, id) AS r FROM c WHERE embedding IS NOT NULL ORDER BY r LIMIT 20)
        UNION ALL
        (SELECT id, 2.0, row_number() OVER (ORDER BY meaning <=> ${meaning}::halfvec, id) AS r FROM c WHERE ${meaning}::text IS NOT NULL AND meaning IS NOT NULL ORDER BY r LIMIT 20)
      ),
      best AS (SELECT id, sum(weight / (10 + r)) AS score FROM ranked GROUP BY id ORDER BY score DESC, id LIMIT 4)
      SELECT d.title, c.content FROM best JOIN c USING (id) JOIN public.tenant_documents d ON d.id = c.document_id ORDER BY best.score DESC, c.id`);
  }
}
