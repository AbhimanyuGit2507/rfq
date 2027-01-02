import { parseCsvLines } from './csv.js';
import { guessColumns } from './guess-columns.js';
import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { unitCode } from '@cd/contracts';
import { DEFAULT_PACK, PACK_IDS, loadDefaultPack, notOnItem, searchWords, type LoadedVerticalPack, type Terms } from '@cd/vertical-packs';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { removeExample, SAMPLE } from '../workspace/example.js';
import { sha256Hex } from '../../common/crypto.js';
import { AtMost, letOthersRun } from '../../common/turns.js';
import { plainNumber } from '../lists/list-reading.js';
import { AuditService } from '../audit/audit.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { EmbeddingService, formatPgVector } from './embedding.service.js';
import { KnowledgeService } from '../knowledge/knowledge.service.js';
import { ALIKE, MeaningService } from './meaning.service.js';
import { mergeSpecs, normId, sanitiseTsTokens } from './normalise.js';

export interface CatalogSearchRow {
  id: string;
  erp_item_id: string;
  sku: string;
  mpn: string | null;
  name: string;
  description: string | null;
  category_code: string | null;
  brand: string | null;
  specs: Record<string, unknown>;
  specs_overrides: Record<string, unknown>;
  base_uom: string;
  uom_conversions: Array<{ uom: string; factor: string; sellable: boolean; purchasable?: boolean }>;
  list_price: string | null;
  standard_cost: string | null;
  qty_available_cache: string | null;
  is_active: boolean;
  rrf: number;
  tier?: number;
  /** Its place among the items nearest in meaning to the line, from 1. */
  meaning_place?: number;
  /** Near enough in meaning to be about the same kind of thing, and not only the nearest there is. */
  is_alike?: boolean;
}

interface UnitThere {
  uom: string;
  factor: string;
  sellable: boolean;
  purchasable: boolean;
}
interface ItemThere {
  sku: string;
  erp_item_id: string;
  mpn: string | null;
  upc: string | null;
  name: string;
  description: string | null;
  category_code: string | null;
  brand: string | null;
  base_uom: string;
  uom_conversions: UnitThere[];
  list_price: string | null;
  standard_cost: string | null;
  qty_available_cache: string | null;
}

/** A distributor's whole catalog is saved in one go, a few hundred items at a time. */
const SAVE_ROWS = 500;
const IMPORT_MS = 180_000;
/** Reading an item takes a tenth of a millisecond, so after this many everybody else's requests get a turn. */
const READ_ROWS = 200;

const SHOWN_PROBLEMS = 200;

/** Two columns can have the same name, and a column is chosen by its name. */
function apart(headers: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((h) => {
    const n = (seen.get(h) ?? 0) + 1;
    seen.set(h, n);
    return n > 1 ? `${h} (${n})` : h;
  });
}

/** What a search finds an item by, from what the item says about itself. */
function searchable(pack: LoadedVerticalPack, item: { sku: string; mpn: string | null; name: string; description: string | null }) {
  const specs = pack.extract(`${item.name} ${item.description ?? ''}`);
  const attrs = Object.entries(specs).map(([k, v]) => `${k}=${v}`).join(' ');
  const embedText = `${item.sku} | ${item.mpn ?? ''} | ${item.name} | ${item.description ?? ''} | ${attrs}`;
  return { specs: { ...specs, _src: Object.fromEntries(Object.keys(specs).map((k) => [k, 'regex'])) } as Record<string, unknown>, embedText, textHash: sha256Hex(embedText) };
}

export interface ItemChange {
  name?: string;
  description?: string | null;
  mpn?: string | null;
  listPrice?: string | null;
  standardCost?: string | null;
  qtyAvailable?: string | null;
  isActive?: boolean;
}

const unitOf = (name: string) => unitCode(name) ?? name.trim().toUpperCase();

/** Comparing wording letter by letter is slow, so only this many of the likeliest items get it. */
const NEAREST = 200;
/** Reading every item's vector is slow too. All are read only where few items share a word with the line. */
const SHARING_WORDS = 1_000;
const MIN_LIKENESS = 0.3;

export const READ_CATALOG = 'catalog.read-again';
/** Rules that know a trade, and could read a list better than those for any product. */
const TRADES = PACK_IDS.filter((id) => id !== DEFAULT_PACK);
/** Enough items to tell a trade by, and few enough to read while somebody waits. */
const TRADE_SAMPLE = 200;

/** The trade the workspace is set to, whose words its catalog is read with. */
async function tradeOf(tx: TenantTx): Promise<string> {
  return (await tx.tenantSettings.findFirst({ select: { vertical_pack: true } }))?.vertical_pack ?? DEFAULT_PACK;
}

@Injectable()
export class CatalogService {
  private readonly imports = new AtMost(1);

  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly embeddings: EmbeddingService,
    private readonly meanings: MeaningService,
    private readonly knowledge: KnowledgeService,
    private readonly audit: AuditService,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {}

  async createImportFromCsv(params: {
    tenantId: string;
    userId: string;
    csvText: string;
    mode: 'full' | 'delta';
  }) {
    const rows = parseCsvLines(params.csvText);
    if (rows.length < 2) {
      throw new AppError('VALIDATION_FAILED', 'CSV must include header row and at least 1 data row', HttpStatus.BAD_REQUEST);
    }
    const headers = apart(rows[0]!);
    const fileKey = `imports/${params.tenantId}/${crypto.randomUUID()}.csv`;
    await this.storage.putObject(fileKey, params.csvText, 'text/csv');

    const proposedMapping = guessColumns(headers);

    const imp = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      return tx.catalogImport.create({
        data: {
          tenant_id: params.tenantId,
          kind: 'catalog',
          mode: params.mode,
          file_key: fileKey,
          mapping: proposedMapping as object,
          status: 'pending',
          total_rows: rows.length - 1,
          created_by: params.userId,
        },
      });
    });

    return {
      importId: imp.id,
      headers,
      previewRows: rows.slice(1, 21),
      proposedMapping,
    };
  }

  /** What in the item list would make matching or pricing worse, so it can be put right in the ERP. */
  async check(tx: TenantTx) {
    const [{ n: items }] = await tx.$queryRaw<[{ n: number }]>`SELECT count(*)::int AS n FROM public.catalog_items WHERE is_active`;
    const twins = (key: 'mpn_norm' | 'name') => tx.$queryRaw<Array<{ total: number; text: string; skus: string[] }>>`
      SELECT count(*) OVER ()::int AS total, min(${key === 'mpn_norm' ? Prisma.sql`mpn` : Prisma.sql`name`}) AS text,
             (array_agg(sku ORDER BY sku))[1:5] AS skus
      FROM public.catalog_items
      WHERE is_active AND ${key === 'mpn_norm' ? Prisma.sql`mpn_norm <> ''` : Prisma.sql`name <> ''`}
      GROUP BY ${key === 'mpn_norm' ? Prisma.sql`mpn_norm` : Prisma.sql`lower(name), base_uom`}
      HAVING count(*) > 1 ORDER BY count(*) DESC, 2 LIMIT 10`;
    const lacking = (where: Prisma.Sql) => tx.$queryRaw<Array<{ total: number; text: string; skus: string[] }>>`
      SELECT count(*) OVER ()::int AS total, name AS text, ARRAY[sku] AS skus
      FROM public.catalog_items WHERE is_active AND ${where} ORDER BY sku LIMIT 10`;
    const found = {
      same_part_number: await twins('mpn_norm'),
      same_name: await twins('name'),
      no_price: await lacking(Prisma.sql`coalesce(list_price, 0) <= 0`),
      no_cost: await lacking(Prisma.sql`coalesce(standard_cost, 0) <= 0`),
      nothing_read: await lacking(Prisma.sql`(specs - '_src') = '{}'::jsonb AND (specs_overrides) = '{}'::jsonb`),
    };
    return {
      items,
      checks: Object.entries(found).map(([kind, rows]) => ({
        kind,
        count: rows[0]?.total ?? 0,
        examples: rows.map(({ text, skus }) => ({ text, skus })),
      })),
    };
  }

  /** Which trade's rules read the items, and another one that reads far more of them. */
  async trade(tx: TenantTx): Promise<{ trade: string; looksLike: string | null }> {
    const trade = await tradeOf(tx);
    const items = await tx.$queryRaw<Array<{ text: string }>>`
      SELECT concat_ws(' ', name, description) AS text FROM public.catalog_items
      WHERE is_active AND erp_item_id NOT LIKE ${`${SAMPLE}%`} ORDER BY id LIMIT ${TRADE_SAMPLE}`;
    const readBy = (id: string) => {
      const pack = loadDefaultPack(id);
      return items.filter((i) => pack.extract(i.text).product !== undefined).length;
    };
    const now = readBy(trade);
    const best = TRADES.filter((id) => id !== trade).map((id) => ({ id, read: readBy(id) })).sort((a, b) => b.read - a.read)[0]!;
    return { trade, looksLike: best.read >= items.length / 2 && best.read > 2 * now ? best.id : null };
  }

  /** Within a change of the trade, so that it is not made without this. The wait lets the change be saved first. */
  async readAgainSoon(tenantId: string): Promise<void> {
    await this.queue.add(READ_CATALOG, { tenantId }, { delay: 1_000, removeOnComplete: true, removeOnFail: 20, attempts: 5, backoff: { type: 'exponential', delay: 5_000 } });
  }

  /** After a long reading of items: the trade may have been changed while it went on. */
  async readAgainIfChanged(tenantId: string, readAs: string): Promise<void> {
    if ((await this.tenancy.withTenant(tenantId, tradeOf)) !== readAs) await this.readAgainSoon(tenantId);
  }

  /** After the trade was changed: what was read from each item before was read with the other trade's words. */
  readAgain(tenantId: string): Promise<void> {
    return this.imports.run(async () => {
      const pack = loadDefaultPack(await this.tenancy.withTenant(tenantId, tradeOf));
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const items = await this.tenancy.withTenant(tenantId, (tx) =>
          tx.catalogItem.findMany({ where: { id: { gt: after } }, orderBy: { id: 'asc' }, take: SAVE_ROWS, select: { id: true, sku: true, mpn: true, name: true, description: true, specs: true } }),
        );
        if (!items.length) return;
        after = items.at(-1)!.id;
        const found = items.map((i) => ({ i, ...searchable(pack, i) }));
        const vectors = this.embeddings.embedBatch(found.map((f) => f.embedText));
        const rows = found.map(({ i, specs, textHash }, n) => {
          const { _src, ...read } = specs;
          return { id: i.id, name: i.name, specs: mergeSpecs(i.specs, read), textHash, embedding: formatPgVector(vectors[n]!) };
        });
        // An item that was saved in the meantime under another name has been read with the new words already.
        await this.tenancy.withTenant(tenantId, (tx) => tx.$executeRaw`
          UPDATE public.catalog_items c SET specs = r.specs, text_hash = r."textHash", embedding = r.embedding::vector, updated_at = now()
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(id uuid, name text, specs jsonb, "textHash" text, embedding text)
          WHERE c.id = r.id AND c.name = r.name`, { timeoutMs: 60_000 });
        await letOthersRun();
      }
    });
  }

  /** One file after another: each takes a whole processor and a good deal of memory while it loads. */
  confirmImportMapping(params: { tenantId: string; importId: string; mapping: Record<string, string | null> }) {
    return this.imports.run(() => this.loadImport(params));
  }

  private async loadImport(params: { tenantId: string; importId: string; mapping: Record<string, string | null> }) {
    const { imp, packId } = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const found = await tx.catalogImport.findUnique({ where: { id: params.importId } });
      if (!found) throw new AppError('NOT_FOUND', 'Catalog import not found', HttpStatus.NOT_FOUND);
      return { imp: found, packId: await tradeOf(tx) };
    });

    const buf = await this.storage.getObjectBuffer(imp.file_key);
    const rows = parseCsvLines(buf.toString('utf8'));
    const headers = apart(rows[0] ?? []);
    const colIndex = new Map<string, number>();
    headers.forEach((h, i) => colIndex.set(h, i));

    const getCol = (row: string[], field: string): string => {
      const hName = params.mapping[field];
      if (!hName) return '';
      const idx = colIndex.get(hName);
      return idx !== undefined ? (row[idx] ?? '').trim() : '';
    };
    /** Whether the file says anything about it. What it does not mention stays as it is. */
    const has = (field: string) => colIndex.has(params.mapping[field] ?? '');
    const there = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const [skus, erpIds] = ['sku', 'erp_item_id'].map((f) => [...new Set(rows.slice(1).map((r) => getCol(r, f)).filter(Boolean))]);
      const found = await tx.$queryRaw<ItemThere[]>`
        SELECT sku, erp_item_id, mpn, upc, name, description, category_code, brand, base_uom, uom_conversions,
               list_price::text, standard_cost::text, qty_available_cache::text
        FROM public.catalog_items WHERE sku = ANY(${skus}::text[]) OR erp_item_id = ANY(${erpIds}::text[])`;
      return { bySku: new Map(found.map((i) => [i.sku, i])), byErpId: new Map(found.map((i) => [i.erp_item_id, i])) };
    });

    const pack = loadDefaultPack(packId);
    const seenSkus = new Set<string>();
    const seenErpIds = new Set<string>();
    // Without such a column the item's number stands in for it, and an item that has the ERP's own keeps that.
    const knowsErpIds = Boolean(params.mapping.erp_item_id) && params.mapping.erp_item_id !== params.mapping.sku;
    const rejects: string[] = ['row,sku,reason'];
    const problems: Array<{ row: number; message: string }> = [];
    const leaveOut = (row: number, sku: string, reason: string, message: string) => {
      rejects.push(`${row},"${sku.replaceAll('"', '""')}","${reason}"`);
      problems.push({ row, message: `${message} The row was left out.` });
    };
    const validRows: Array<{
      erpItemId: string;
      sku: string;
      skuNorm: string;
      mpn: string | null;
      mpnNorm: string | null;
      upc: string | null;
      name: string;
      description: string | null;
      categoryCode: string | null;
      brand: string | null;
      baseUom: string;
      uomConversions: Array<{ uom: string; factor: string; sellable: boolean; purchasable: boolean }>;
      listPrice: string | null;
      standardCost: string | null;
      qtyAvailable: string | null;
      specs: Record<string, unknown>;
      textHash: string;
      embedText: string;
    }> = [];

    for (let r = 1; r < rows.length; r++) {
      if (r % READ_ROWS === 0) await letOthersRun();
      const row = rows[r]!;
      const sku = getCol(row, 'sku');
      if (row.every((cell) => !cell.trim())) continue;
      if (!sku) {
        leaveOut(r + 1, '', 'Missing SKU', 'The SKU is empty.');
        continue;
      }
      if (seenSkus.has(sku)) {
        leaveOut(r + 1, sku, 'Duplicate SKU in file', `${sku} is in the file twice.`);
        continue;
      }
      seenSkus.add(sku);
      const old = there.bySku.get(sku) ?? (knowsErpIds ? there.byErpId.get(getCol(row, 'erp_item_id')) : undefined);
      const name = getCol(row, 'name') || old?.name || getCol(row, 'description');
      if (!name) {
        leaveOut(r + 1, sku, 'Missing name/description', `${sku} is a new item and has no name.`);
        continue;
      }

      const listPriceRaw = getCol(row, 'list_price');
      const stdCostRaw = getCol(row, 'standard_cost');
      const qtyAvailRaw = getCol(row, 'qty_available');

      const parseOptDec = (s: string) => (s ? (plainNumber(s) ?? 'INVALID') : null);
      const lp = parseOptDec(listPriceRaw);
      const sc = parseOptDec(stdCostRaw);
      if (lp === 'INVALID' || sc === 'INVALID') {
        leaveOut(r + 1, sku, 'Invalid price/cost decimal', `The ${lp === 'INVALID' ? `price “${listPriceRaw}”` : `cost “${stdCostRaw}”`} of ${sku} is not a number.`);
        continue;
      }
      const qty = parseOptDec(qtyAvailRaw);
      if (qty === 'INVALID') problems.push({ row: r + 1, message: `The stock “${qtyAvailRaw}” of ${sku} is not a number and was not used.` });

      const baseUom = getCol(row, 'base_uom') ? unitOf(getCol(row, 'base_uom')) : (old?.base_uom ?? 'EA');
      const conversions: UnitThere[] = [{ uom: baseUom, factor: '1', sellable: true, purchasable: true }];
      const uom2 = unitOf(getCol(row, 'uom_2'));
      const fac2 = getCol(row, 'factor_2');
      if (has('uom_2') && has('factor_2')) {
        const factor = plainNumber(fac2);
        if (uom2 && uom2 !== baseUom && Number(factor) > 0) conversions.push({ uom: uom2, factor: factor!, sellable: true, purchasable: true });
        else if (uom2 && uom2 !== baseUom && fac2) problems.push({ row: r + 1, message: `The pack size “${fac2}” of ${sku} is not a number and was not used.` });
      } else if (old?.base_uom === baseUom) {
        conversions.push(...old.uom_conversions.filter((c) => c.uom !== baseUom));
      }

      const text = (field: string, before: string | null | undefined) => (has(field) ? getCol(row, field) || null : (before ?? null));
      const mpn = text('mpn', old?.mpn);
      const upc = text('upc', old?.upc);
      const description = text('description', old?.description);
      const categoryCode = text('category', old?.category_code);
      const brand = text('brand', old?.brand);
      const erpItemId = getCol(row, 'erp_item_id') || sku;
      if (seenErpIds.has(erpItemId)) {
        leaveOut(r + 1, sku, 'Another row has the same ERP number', `Another row has the same ERP number as ${sku}.`);
        continue;
      }
      seenErpIds.add(erpItemId);

      validRows.push({
        erpItemId,
        sku,
        skuNorm: normId(sku),
        mpn,
        mpnNorm: mpn ? normId(mpn) : null,
        upc,
        name,
        description,
        categoryCode,
        brand,
        baseUom,
        uomConversions: conversions,
        listPrice: has('list_price') ? lp : (old?.list_price ?? null),
        standardCost: has('standard_cost') ? sc : (old?.standard_cost ?? null),
        qtyAvailable: has('qty_available') && qty !== 'INVALID' ? qty : (old?.qty_available_cache ?? null),
        ...searchable(pack, { sku, mpn, name, description }),
      });
    }

    let rejectKey: string | null = null;
    if (rejects.length > 1) {
      rejectKey = `imports/${params.tenantId}/${imp.id}-rejects.csv`;
      await this.storage.putObject(rejectKey, rejects.join('\n'), 'text/csv');
    }

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      for (let i = 0; i < validRows.length; i += SAVE_ROWS) {
        const rowsNow = validRows.slice(i, i + SAVE_ROWS);
        const embeddings = this.embeddings.embedBatch(rowsNow.map((v) => v.embedText));
        await letOthersRun();
        const batch = rowsNow.map((v, k) => ({ ...v, embedding: formatPgVector(embeddings[k]!) }));
        const ids = JSON.stringify(rowsNow.map(({ sku, skuNorm, erpItemId }) => ({ sku, skuNorm, erpItemId })));
        const claimed = Prisma.sql`jsonb_to_recordset(${ids}::jsonb) AS r(sku text, "skuNorm" text, "erpItemId" text)
          WHERE c.tenant_id = ${params.tenantId}::uuid AND c.erp_item_id = r."erpItemId" AND c.sku <> r.sku`;
        // Apart from the rest, and only where it is another one: saving over it keeps everybody who
        // refers to the item waiting until the whole catalog is in, an approval for example.
        if (knowsErpIds) {
          // The ERP's number stays with an item for good, so another SKU under it is the same item renamed.
          await tx.$executeRaw`
            UPDATE public.catalog_items c SET sku = r.sku, sku_norm = r."skuNorm" FROM ${claimed}
            AND NOT EXISTS (SELECT 1 FROM public.catalog_items o WHERE o.tenant_id = ${params.tenantId}::uuid AND o.sku = r.sku)
          `;
          await tx.$executeRaw`UPDATE public.catalog_items c SET erp_item_id = 'replaced:' || c.id FROM ${claimed}`;
          await tx.$executeRaw`
            UPDATE public.catalog_items c SET erp_item_id = r."erpItemId"
            FROM jsonb_to_recordset(${ids}::jsonb) AS r(sku text, "erpItemId" text)
            WHERE c.tenant_id = ${params.tenantId}::uuid AND c.sku = r.sku AND c.erp_item_id <> r."erpItemId"
          `;
        }
        await tx.$executeRaw`
          INSERT INTO public.catalog_items
            (tenant_id, erp_item_id, sku, sku_norm, mpn, mpn_norm, upc, name, description, category_code, brand, specs,
             base_uom, uom_conversions, list_price, standard_cost, cost_updated_at, qty_available_cache, is_active,
             text_hash, embedding, embedding_model)
          SELECT ${params.tenantId}::uuid,
                 -- Without a column for it, a SKU can be what another item is called in the ERP.
                 CASE WHEN EXISTS (SELECT 1 FROM public.catalog_items o WHERE o.tenant_id = ${params.tenantId}::uuid AND o.erp_item_id = r."erpItemId" AND o.sku <> r.sku)
                      THEN 'file:' || r.sku ELSE r."erpItemId" END, r.sku, r."skuNorm", r.mpn, r."mpnNorm", r.upc, r.name, r.description,
                 r."categoryCode", r.brand, r.specs, r."baseUom", r."uomConversions", r."listPrice", r."standardCost",
                 CASE WHEN r."standardCost" IS NOT NULL THEN now() END, r."qtyAvailable", true,
                 r."textHash", r.embedding::vector, 'local-1024'
          FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS r(
            "erpItemId" text, sku text, "skuNorm" text, mpn text, "mpnNorm" text, upc text, name text, description text,
            "categoryCode" text, brand text, specs jsonb, "baseUom" text, "uomConversions" jsonb, "listPrice" numeric,
            "standardCost" numeric, "qtyAvailable" numeric, "textHash" text, embedding text)
          ON CONFLICT (tenant_id, sku) DO UPDATE SET
            sku_norm = EXCLUDED.sku_norm, mpn = EXCLUDED.mpn, mpn_norm = EXCLUDED.mpn_norm,
            upc = EXCLUDED.upc, name = EXCLUDED.name, description = EXCLUDED.description, category_code = EXCLUDED.category_code,
            brand = EXCLUDED.brand, specs = EXCLUDED.specs, base_uom = EXCLUDED.base_uom, uom_conversions = EXCLUDED.uom_conversions,
            list_price = EXCLUDED.list_price, standard_cost = EXCLUDED.standard_cost,
            cost_updated_at = CASE WHEN ${has('standard_cost')} AND EXCLUDED.standard_cost IS NOT NULL THEN now() ELSE catalog_items.cost_updated_at END,
            qty_available_cache = EXCLUDED.qty_available_cache,
            is_active = true, text_hash = EXCLUDED.text_hash, embedding = EXCLUDED.embedding, embedding_model = EXCLUDED.embedding_model,
            erp_synced_at = now(), updated_at = now()
        `;
      }

      if (validRows.some((v) => !v.erpItemId.startsWith(SAMPLE))) await removeExample(tx);
      if (imp.mode === 'full' && validRows.length > 0) {
        await tx.$executeRaw`
          UPDATE public.catalog_items SET is_active = false, updated_at = now()
          WHERE tenant_id = ${params.tenantId}::uuid AND is_active AND sku <> ALL(${[...seenSkus]}::text[])
        `;
      }

      await tx.catalogImport.update({
        where: { id: imp.id },
        data: {
          mapping: params.mapping as object,
          status: 'completed',
          valid_rows: validRows.length,
          rejected_rows: rejects.length - 1,
          reject_report_key: rejectKey,
        },
      });
    }, { timeoutMs: IMPORT_MS });
    await this.readAgainIfChanged(params.tenantId, packId);
    await this.meanings.readSoon(params.tenantId);

    return {
      importId: imp.id,
      status: 'completed',
      validRows: validRows.length,
      rejectedRows: rejects.length - 1,
      rejectReportKey: rejectKey,
      problems: problems.slice(0, SHOWN_PROBLEMS),
      problemCount: problems.length,
    };
  }

  /** For a company that keeps its items here. Where an ERP keeps them, the next reading would undo the change. */
  async changeItem(params: { tenantId: string; userId: string; itemId: string; change: ItemChange }) {
    const { change } = params;
    const changed = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const before = await tx.catalogItem.findUnique({ where: { id: params.itemId } });
      if (!before) throw new AppError('NOT_FOUND', 'Catalog item not found', HttpStatus.NOT_FOUND);
      if (await tx.erpConnection.findFirst({ where: { status: { not: 'disconnected' } }, select: { id: true } })) {
        throw new AppError('INVALID_TRANSITION', 'Your items come from your ERP. Change the item there, and it is updated here.', HttpStatus.CONFLICT);
      }
      const same = { sku: before.sku, name: change.name ?? before.name, description: change.description === undefined ? before.description : change.description, mpn: change.mpn === undefined ? before.mpn : change.mpn };
      const found = searchable(loadDefaultPack(await tradeOf(tx)), same);
      const after = await tx.catalogItem.update({
        where: { id: before.id },
        data: {
          name: same.name,
          description: same.description,
          mpn: same.mpn,
          mpn_norm: same.mpn ? normId(same.mpn) : null,
          specs: found.specs as object,
          text_hash: found.textHash,
          ...(change.listPrice === undefined ? {} : { list_price: change.listPrice }),
          ...(change.standardCost === undefined ? {} : { standard_cost: change.standardCost, cost_updated_at: change.standardCost === null ? null : new Date() }),
          ...(change.qtyAvailable === undefined ? {} : { qty_available_cache: change.qtyAvailable }),
          ...(change.isActive === undefined ? {} : { is_active: change.isActive }),
          updated_at: new Date(),
        },
      });
      if (found.textHash !== before.text_hash) {
        const [vector] = this.embeddings.embedBatch([found.embedText]);
        await tx.$executeRaw`UPDATE public.catalog_items SET embedding = ${formatPgVector(vector!)}::vector WHERE id = ${before.id}::uuid`;
      }
      const said = (i: typeof before) => ({ sku: i.sku, name: i.name, mpn: i.mpn, listPrice: i.list_price, cost: i.standard_cost, stock: i.qty_available_cache, active: i.is_active });
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'catalog_item.update',
        entity: 'catalog_item',
        entityId: before.id,
        before: said(before),
        after: said(after),
      });
      return after;
    });
    await this.meanings.readSoon(params.tenantId);
    return changed;
  }

  /** Tiered Retrieval SQL (ADR-011 & ADR-012 §14.2). Runs inside active withTenant tx. */
  async tieredRetrievalInTx(
    tx: TenantTx,
    params: {
      tenantId: string;
      cleanedQuery: string;
      extractedAttrs: Record<string, unknown>;
      packId?: string;
      limit?: number;
      /** What the line means, from MeaningService. Without it the words alone are searched. */
      meaning?: string | null;
      /** Wordings that mean the same, so that a line finds an item by its other names. */
      terms?: Terms;
    },
  ): Promise<{ candidates: CatalogSearchRow[]; tierUsed: number }> {
    const pack = loadDefaultPack(params.packId ?? DEFAULT_PACK);
    const words = sanitiseTsTokens(params.cleanedQuery);
    // "with" and "in" stand in nearly every name, and would have nearly every item ranked.
    const telling = words.filter((w) => !pack.spec.filler_words.includes(w));
    const tokensWith = (terms?: Terms) => [...new Set([...(telling.length > 0 ? telling : words), ...sanitiseTsTokens(searchWords(params.cleanedQuery, terms).join(' '))])];
    const tokens = tokensWith(params.terms);
    // For the step that ranks the whole catalog, where each further word is felt.
    const said = tokensWith();
    const queryVec = this.embeddings.hashEmbed(
      `${params.cleanedQuery} ${Object.entries(params.extractedAttrs).map(([k, v]) => `${k}=${v}`).join(' ')}`,
    );
    const vecStr = formatPgVector(queryVec);
    // Items of any filter below, so they are looked up once.
    const byMeaning = params.meaning ? await this.meanings.nearest(tx, params.tenantId, params.meaning) : [];
    const nearest = byMeaning.map((n) => n.id);
    const placeOf = new Map(byMeaning.map((n, i) => [n.id, { meaning_place: i + 1, is_alike: n.distance <= ALIKE }]));

    const runTierQuery = async (
      categorical: Record<string, unknown>,
      numericRanges: Array<{ key: string; min: number; max: number }>,
      oneOf: Array<{ key: string; values: string[] }>,
    ): Promise<CatalogSearchRow[]> => {
      const sqlParams: unknown[] = [
        params.tenantId,
        params.cleanedQuery,
        tokens.length > 0 ? tokens : ['_none_'],
        vecStr,
        JSON.stringify(categorical),
        nearest,
      ];
      let rangeSql = '';
      for (const nr of numericRanges) {
        // Key comes exclusively from validated vertical pack definition
        if (!/^[a-z0-9_]+$/.test(nr.key)) continue;
        const pMin = sqlParams.push(nr.min);
        const pMax = sqlParams.push(nr.max);
        rangeSql += ` AND (specs->>'${nr.key}') ~ '^\\d+(\\.\\d+)?$' AND (specs->>'${nr.key}')::numeric BETWEEN $${pMin} AND $${pMax}`;
      }

      for (const f of oneOf) {
        if (!/^[a-z0-9_]+$/.test(f.key)) continue;
        rangeSql += ` AND specs->>'${f.key}' = ANY($${sqlParams.push(f.values)}::text[])`;
      }

      const sql = `
        WITH filt AS MATERIALIZED (
          SELECT id, sku, search_text, search_tsv, embedding
          FROM public.catalog_items
          WHERE tenant_id = $1::uuid AND is_active
            AND specs @> $5::jsonb
            ${rangeSql}
        ),
        -- Many items of a big catalog score the same for a line. The part number then decides, so that the same
        -- line finds the same items every time and not the ones the database happens to read first.
        -- Each step hands on the columns the next one needs. Joining back by id is very slow until the
        -- database has counted a newly imported catalog.
        -- Half a catalog can share a word with the line, and ts_rank_cd is slow, so ts_rank picks which it ranks.
        shortlist AS MATERIALIZED (
          SELECT id, sku, search_text, embedding, search_tsv, tq
          FROM filt, to_tsquery('simple', array_to_string($3::text[], ' | ')) tq
          WHERE search_tsv @@ tq
          ORDER BY ts_rank(search_tsv, tq) DESC, sku LIMIT ${SHARING_WORDS}
        ),
        fts AS MATERIALIZED (
          SELECT id, sku, search_text, embedding, row_number() OVER (ORDER BY ts_rank_cd(search_tsv, tq) DESC, sku) AS r
          FROM shortlist
        ),
        pool AS (
          SELECT id, sku, search_text, embedding FROM fts WHERE (SELECT count(*) FROM fts) >= ${NEAREST}
          UNION ALL
          SELECT id, sku, search_text, embedding FROM filt WHERE (SELECT count(*) FROM fts) < ${NEAREST}
        ),
        vec AS MATERIALIZED (
          SELECT id, sku, search_text, row_number() OVER (ORDER BY embedding <=> $4::vector, sku) AS r
          FROM pool WHERE embedding IS NOT NULL
          ORDER BY embedding <=> $4::vector, sku LIMIT ${NEAREST}
        ),
        near AS MATERIALIZED (
          SELECT id, sku, word_similarity($2, search_text) AS likeness
          FROM (SELECT id, sku, search_text FROM fts WHERE r <= ${NEAREST} UNION SELECT id, sku, search_text FROM vec) n
        ),
        lex AS (
          SELECT id, row_number() OVER (ORDER BY likeness DESC, sku) AS r
          FROM near WHERE likeness >= ${MIN_LIKENESS}
          ORDER BY likeness DESC, sku LIMIT 50
        ),
        meant AS (
          SELECT id, row_number() OVER (ORDER BY place) AS r
          FROM unnest($6::uuid[]) WITH ORDINALITY AS n(id, place) JOIN filt USING (id)
        ),
        fused AS (
          SELECT id, sum(weight / (60 + r))::float8 AS rrf
          FROM (
            SELECT id, r, 1.0 AS weight FROM lex
            UNION ALL SELECT id, r, 1.0 FROM fts WHERE r <= 50
            UNION ALL SELECT id, r, 1.0 FROM vec WHERE r <= 50
            -- Measured on lines of real buyers: what is meant finds more than any of the others.
            UNION ALL SELECT id, r, 2.0 FROM meant WHERE r <= 50
          ) u
          GROUP BY id
        )
        SELECT c.id, c.erp_item_id, c.sku, c.mpn, c.name, c.description, c.category_code, c.brand,
               c.specs, c.specs_overrides, c.base_uom, c.uom_conversions,
               c.list_price::text, c.standard_cost::text, c.qty_available_cache::text, c.is_active,
               f.rrf
        FROM fused f JOIN public.catalog_items c ON c.id = f.id
        ORDER BY f.rrf DESC, c.sku
        LIMIT ${params.limit ?? 25}
      `;
      return tx.$queryRawUnsafe<CatalogSearchRow[]>(sql, ...sqlParams);
    };

    const buildFilters = (minRel: 'low' | 'medium' | 'high' | 'none') => {
      const categorical: Record<string, unknown> = {};
      const numericRanges: Array<{ key: string; min: number; max: number }> = [];
      const oneOf: Array<{ key: string; values: string[] }> = [];
      if (minRel === 'none') return { categorical, numericRanges, oneOf };

      for (const attr of pack.spec.attributes) {
        const val = params.extractedAttrs[attr.key];
        if (val === undefined || val === null) continue;
        if (minRel === 'high' && attr.reliability !== 'high') continue;
        if (minRel === 'medium' && attr.reliability === 'low') continue;

        if (attr.type === 'length' && typeof val === 'number') {
          const tol = Number(attr.tolerance) || 0.001;
          numericRanges.push({ key: attr.key, min: val - tol, max: val + tol });
        } else {
          // "washers" and "stainless" cover several exact values.
          const narrower = attr.type === 'enum' ? attr.broader?.[String(val)] : undefined;
          if (narrower) oneOf.push({ key: attr.key, values: [String(val), ...narrower] });
          else categorical[attr.key] = val;
        }
      }
      return { categorical, numericRanges, oneOf };
    };

    const f1 = buildFilters('low');
    const hasFilters = Object.keys(f1.categorical).length > 0 || f1.numericRanges.length > 0 || f1.oneOf.length > 0;
    let tierUsed = 3;
    let rows: CatalogSearchRow[] = [];

    if (hasFilters) {
      rows = await runTierQuery(f1.categorical, f1.numericRanges, f1.oneOf);
      tierUsed = 1;
    }
    // A wider tier adds to the tighter one. Replacing it could push the only right item past the limit.
    const widen = async (tier: number, load: () => Promise<CatalogSearchRow[]>) => {
      const seen = new Set(rows.map((r) => r.id));
      const more = (await load()).filter((r) => !seen.has(r.id)).map((r) => ({ ...r, tier }));
      rows = [...rows, ...more];
      if (more.length > 0) tierUsed = tier;
    };
    rows = rows.map((r) => ({ ...r, tier: 1 }));
    if (hasFilters && rows.length < 5) {
      const f2 = buildFilters('high');
      await widen(2, () => runTierQuery(f2.categorical, f2.numericRanges, f2.oneOf));
    }
    if (rows.length < 5) await widen(3, () => runTierQuery({}, [], []));

    // Always union top-10 unfiltered results by word and by meaning (tier=0, §14.2), if there is room for any
    const limit = params.limit ?? 25;
    const lexUnfiltered = rows.length >= limit ? [] : await tx.$queryRawUnsafe<CatalogSearchRow[]>(
      `
      WITH shortlist AS MATERIALIZED (
        SELECT id, sku, search_text, search_tsv, tq
        FROM public.catalog_items, to_tsquery('simple', array_to_string($3::text[], ' | ')) tq
        WHERE tenant_id = $1::uuid AND is_active AND search_tsv @@ tq
        ORDER BY ts_rank(search_tsv, tq) DESC, sku LIMIT ${SHARING_WORDS}
      ),
      fts AS MATERIALIZED (
        SELECT id, sku, search_text, row_number() OVER (ORDER BY ts_rank_cd(search_tsv, tq) DESC, sku) AS r
        FROM shortlist
        ORDER BY r LIMIT ${NEAREST}
      ),
      near AS MATERIALIZED (SELECT id, sku, word_similarity($2, search_text) AS likeness FROM fts),
      lex AS (
        SELECT id, row_number() OVER (ORDER BY likeness DESC, sku) AS r
        FROM near WHERE likeness >= ${MIN_LIKENESS}
        ORDER BY likeness DESC, sku LIMIT 10
      ),
      fused AS (
        SELECT id, sum(weight / (60 + r))::float8 AS rrf
        FROM (
          SELECT id, r, 1.0 AS weight FROM lex
          UNION ALL SELECT id, r, 1.0 FROM fts WHERE r <= 10
          UNION ALL SELECT id, r, 2.0 FROM unnest($4::uuid[]) WITH ORDINALITY AS n(id, r) WHERE r <= 10
        ) u
        GROUP BY id
      )
      SELECT c.id, c.erp_item_id, c.sku, c.mpn, c.name, c.description, c.category_code, c.brand,
             c.specs, c.specs_overrides, c.base_uom, c.uom_conversions,
             c.list_price::text, c.standard_cost::text, c.qty_available_cache::text, c.is_active,
             f.rrf
      FROM fused f JOIN public.catalog_items c ON c.id = f.id AND c.is_active
      ORDER BY f.rrf DESC, c.sku
      LIMIT 10
      `,
      params.tenantId,
      params.cleanedQuery,
      said.length > 0 ? said : ['_none_'],
      nearest,
    );

    const byId = new Map<string, CatalogSearchRow>();
    for (const r of rows) byId.set(r.id, r);
    for (const r of lexUnfiltered) {
      if (!byId.has(r.id)) {
        byId.set(r.id, { ...r, tier: 0 });
      }
    }

    const candidates = Array.from(byId.values(), (c) => ({ ...c, ...placeOf.get(c.id) })).slice(0, limit);
    return { candidates, tierUsed };
  }

  async searchManual(params: { tenantId: string; q: string; attrs?: Record<string, unknown> }) {
    const trimmed = params.q.trim();
    if (!trimmed) {
      return this.tenancy.withTenant(params.tenantId, (tx) => tx.catalogItem.findMany({ where: { is_active: true }, take: 20, orderBy: { sku: 'asc' } }));
    }
    const [meaning] = await this.meanings.forSearch(params.tenantId, [trimmed], 3_000);
    const { exact, candidates, terms } = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const idNorm = normId(trimmed);
      const exact = await tx.catalogItem.findMany({
        where: {
          is_active: true,
          OR: [{ sku_norm: idNorm }, { mpn_norm: idNorm }, { upc: trimmed }],
        },
        take: 5,
      });

      const packId = await tradeOf(tx);
      const pack = loadDefaultPack(packId);
      const cleaned = pack.cleanQueryText(trimmed);
      const terms = await this.knowledge.termsIn(tx, params.tenantId);
      const { candidates } = await this.tieredRetrievalInTx(tx, {
        tenantId: params.tenantId,
        cleanedQuery: cleaned || trimmed,
        extractedAttrs: { ...pack.extract(trimmed), ...(params.attrs ?? {}) },
        packId,
        limit: 20,
        meaning,
        terms,
      });
      return { exact, candidates, terms };
    });
    const named = new Set(exact.map((e) => e.id));
    // Whoever types a number wants that item, and the others matter little.
    if (exact.length > 0) return [...exact, ...candidates.filter((c) => !named.has(c.id))].slice(0, 20);
    const best = await this.meanings.bestFirst(trimmed, candidates);
    // An item that has every word of it, or the same in other words, before the others.
    const hasAll = new Set(best.filter((c) => notOnItem(trimmed, [c.name, c.description, c.sku, c.mpn, c.brand], terms).length === 0));
    return [...best.filter((c) => hasAll.has(c)), ...best.filter((c) => !hasAll.has(c))].slice(0, 20);
  }
}
