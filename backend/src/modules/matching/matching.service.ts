import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { Evidence, MatchCandidate, MatchResult } from '@cd/contracts';
import type { RfqLine } from '@prisma/client';
import { loadDefaultPack, LoadedVerticalPack } from '@cd/vertical-packs';
import { CatalogSearchRow, CatalogService } from '../catalog/catalog.service.js';
import { normId } from '../catalog/normalise.js';
import { RerankOutput } from '../llm/llm.types.js';
import { LlmService } from '../llm/llm.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { AtMost } from '../../common/turns.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { inTurn } from '../understanding/turns.js';
import { decideFromSearch, decideKnown, Decision, DecisionCandidate, describeEvidence, hasConflict, openQuestions } from './decision.js';
import { aliasKey, changesTheItem, evidenceFor, itemWithSameWording, unreadWords, withMaker } from './match-inputs.js';

type ExactItem = {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  specs: unknown;
  specs_overrides: unknown;
};

function toCandidate(
  item: ExactItem,
  requested: Record<string, unknown>,
  pack: LoadedVerticalPack,
  stage: MatchCandidate['stage'],
  score = 1,
  tier?: number,
  unread: readonly string[] = [],
): DecisionCandidate {
  const evidence = evidenceFor(requested, item, pack, unread);
  return {
    catalogItemId: item.id,
    score,
    stage,
    ...(tier !== undefined ? { tier } : {}),
    sku: item.sku,
    name: item.name,
    evidence,
    conflicts: evidence
      .filter((e) => e.state === 'conflict')
      .map((e) => ({ attribute: e.attribute, requested: e.requested ?? '', item: e.item ?? '' })),
  };
}

/** Lines searched in one transaction, and how many of those one worker runs side by side: each keeps a database processor busy. */
const SEARCH_LINES = 10;
const SEARCHES_AT_ONCE = 4;

/** Keeps one review request at a few thousand tokens. */
const REVIEW_LINES = 4;
/** Review requests one worker has out at the model at a time. */
const REVIEWS_AT_ONCE = 16;
const REVIEW_CANDIDATES = 10;

/** An item's facts without the note of where each came from. */
function withoutSource(specs: unknown): Record<string, unknown> {
  const { _src, ...facts } = (specs ?? {}) as Record<string, unknown>;
  return facts;
}

/** A request as the search needs it. One that was never stored has no id. */
export interface RequestToMatch {
  id?: string;
  customer_id: string | null;
  lines: Array<Pick<RfqLine, 'line_no' | 'raw_text' | 'description_raw' | 'part_number_raw' | 'attributes' | 'uom_raw'> & { qty: { toString(): string } | null }>;
}

@Injectable()
export class MatchingService {
  private readonly searches = new AtMost(SEARCHES_AT_ONCE);
  private readonly reviews = new AtMost(REVIEWS_AT_ONCE);

  constructor(
    private readonly tenancy: TenancyService,
    private readonly catalog: CatalogService,
    private readonly llm: LlmService,
    @InjectQueue(QUEUES.PRICE) private readonly priceQueue: Queue,
    @InjectQueue(QUEUES.ORDERS) private readonly ordersQueue: Queue,
  ) {}

  async matchLinesForRfq(params: {
    tenantId: string;
    rfqId: string;
    requestId: string;
  }): Promise<MatchResult[]> {
    const data = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      // Saved on an earlier try that failed before the next job was queued.
      if (rfq?.stage === 'match.lines') return { next: rfq.intent } as const;
      if (!rfq || (rfq.stage !== 'customers.resolve' && rfq.stage !== 'understand.extract')) {
        return null;
      }
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      return { rfq, packId: settings?.vertical_pack ?? 'fasteners' };
    });

    if (!data) return [];
    if ('next' in data) {
      await this.queueNext(params, data.next);
      return [];
    }

    const { rfq, packId } = data;
    const startedAt = new Date();
    const finalResults = await this.proposeMatches({ tenantId: params.tenantId, rfq, packId, useWording: true });

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'match.lines',
          attempt: 1,
          status: 'ok',
          output: finalResults as unknown as object,
          started_at: startedAt,
          finished_at: new Date(),
        },
      });
      await tx.rfq.update({
        where: { id: params.rfqId },
        data: { status: 'matched', stage: 'match.lines' },
      });
    });

    await this.queueNext(params, rfq.intent);
    return finalResults;
  }

  private async queueNext(params: { tenantId: string; rfqId: string; requestId: string }, intent: string | null | undefined): Promise<void> {
    if (intent === 'PURCHASE_ORDER') {
      await this.ordersQueue.add(
        'orders.compare',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        await inTurn(this.tenancy, params.tenantId, `orders:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
      );
    } else {
      await this.priceQueue.add(
        'price.draft',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        await inTurn(this.tenancy, params.tenantId, `price:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
      );
    }
  }

  /** What each line of a request would match, without saving anything. */
  async proposeMatches(params: {
    tenantId: string;
    rfq: RequestToMatch;
    packId: string;
    useWording: boolean;
  }): Promise<MatchResult[]> {
    const { rfq, packId } = params;
    const pack = loadDefaultPack(packId);

    type Pending = {
      lineNo: number;
      rawText: string;
      attrs: Record<string, unknown>;
      decided: Decision | null;
      candidates: DecisionCandidate[];
      rows: CatalogSearchRow[];
      tierUsed: number | null;
      sameWording: string | null;
      unknownPartNumber: string | null;
    };
    const pending: Pending[] = rfq.lines.map((line) => ({
      lineNo: line.line_no,
      rawText: line.raw_text,
      attrs: (line.attributes ?? {}) as Record<string, unknown>,
      decided: null,
      candidates: [],
      rows: [],
      tierUsed: null,
      sameWording: null,
      unknownPartNumber: null,
    }));

    const findItems = async (tx: TenantTx, from: number) => {
      for (const [k, line] of rfq.lines.slice(from, from + SEARCH_LINES).entries()) {
        const entry = pending[from + k]!;
        const attrs = entry.attrs;
        const unread = unreadWords(line, pack);
        const pnRaw = line.part_number_raw?.trim() ?? '';

        // Stage 1: the buyer named an item (their own part number, our SKU, the maker's number, a UPC)
        const exact: DecisionCandidate[] = [];
        if (pnRaw) {
          const pnNorm = normId(pnRaw);
          const cpn = rfq.customer_id
            ? await tx.customerPartNumber.findFirst({
                where: { customer_id: rfq.customer_id, part_number_norm: pnNorm },
                include: { catalog_item: true },
              })
            : null;
          const items = cpn?.catalog_item.is_active
            ? [cpn.catalog_item]
            : await tx.catalogItem.findMany({
                where: { is_active: true, OR: [{ sku_norm: pnNorm }, { mpn_norm: pnNorm }, { upc: pnRaw }] },
                take: 5,
              });
          if (items.length === 0) {
            // "Ridge Union 058601": the maker's name and number in one cell. Both have to be the item's.
            const byMaker = await tx.catalogItem.findMany({
              where: { is_active: true, brand: { not: null }, mpn_norm: { in: withMaker.numbers(pnRaw).map(normId) } },
              take: 50,
            });
            items.push(...byMaker.filter((i) => withMaker.names(pnRaw, i)).slice(0, 5));
          }
          exact.push(...items.map((i) => toCandidate(i, attrs, pack, 'EXACT', 1, undefined, unread)));
          const changes = exact.length === 1 ? changesTheItem(exact[0]!.evidence, pack) : [];
          if (changes.length > 0) {
            entry.decided = {
              decision: 'needs_choice',
              chosen: null,
              alternatives: exact,
              confidence: 0.5,
              reason: `Part number ${pnRaw} matches ${exact[0]!.sku}, but the buyer also wrote “${changes.join(', ')}”`,
            };
            continue;
          }
          if (exact.length === 1) {
            entry.decided = decideKnown(exact[0]!, 0.99, `Part number ${pnRaw} matches ${exact[0]!.sku}`);
            continue;
          }
          if (exact.length > 1) {
            entry.decided = {
              decision: 'needs_choice',
              chosen: null,
              alternatives: exact,
              confidence: 0.5,
              reason: `Part number ${pnRaw} belongs to ${exact.length} items`,
            };
            continue;
          }
          entry.unknownPartNumber = pnRaw;
        }

        // Stage 2: wording a rep confirmed before, for this customer first, then for everyone
        const key = aliasKey(line, pack);
        const include = { catalog_item: true } as const;
        const own = rfq.customer_id
          ? await tx.skuAlias.findFirst({
              where: { customer_id: rfq.customer_id, raw_text_norm: key, status: 'active' },
              include,
            })
          : null;
        const alias =
          own ??
          (await tx.skuAlias.findFirst({ where: { customer_id: null, raw_text_norm: key, status: 'active' }, include }));
        if (params.useWording && alias?.catalog_item.is_active) {
          const candidate = toCandidate(alias.catalog_item, attrs, pack, own ? 'ALIAS_CUSTOMER' : 'ALIAS_TENANT', 1, undefined, unread);
          const neverConfirmed = alias.source === 'HISTORICAL_PDF' && alias.confirmations === 0;
          if (neverConfirmed) {
            entry.decided = {
              decision: 'needs_choice',
              chosen: null,
              alternatives: [candidate],
              confidence: 0.5,
              reason: 'Same wording as a past quote, not confirmed by a rep yet',
            };
            continue;
          }
          // Wording that leaves something open is only trusted where a person chose the item for it,
          // and only for that customer: "3/8 hex bolts" means something else to the next one.
          const open = openQuestions(candidate.evidence);
          const trusted = own
            ? open.length === 0 || alias.source === 'REP_CORRECTION' || alias.confirmations >= 2
            : open.length === 0 && (alias.confirmations >= 2 || alias.verified_by !== null);
          if (own && !trusted) {
            entry.decided = {
              decision: 'needs_choice',
              chosen: null,
              alternatives: [candidate],
              confidence: 0.5,
              reason: `This customer used the same wording once before, but ${describeEvidence(open[0]!)}`,
            };
            continue;
          }
          if (trusted) {
            entry.decided = own
              ? decideKnown(candidate, 0.97, 'This customer used the same wording before')
              : decideKnown(candidate, 0.93, 'Other customers used the same wording for this item');
            continue;
          }
        }

        // Stage 3: search
        const cleaned = pack.cleanQueryText(line.description_raw || line.raw_text);
        const { candidates, tierUsed } = await this.catalog.tieredRetrievalInTx(tx, {
          tenantId: params.tenantId,
          cleanedQuery: cleaned || line.raw_text,
          extractedAttrs: attrs,
          packId,
          limit: 25,
        });
        entry.rows = candidates;
        entry.tierUsed = tierUsed;
        // A part number we do not know may be for something else, whatever the words say.
        const named = itemWithSameWording(line, candidates);
        entry.sameWording = entry.unknownPartNumber ? null : named;
        entry.candidates = candidates
          .map((c) => toCandidate(c, attrs, pack, 'RETRIEVAL', c.rrf, c.tier ?? tierUsed, unread))
          .sort((a, b) => a.conflicts.length - b.conflicts.length || Number(b.catalogItemId === named) - Number(a.catalogItemId === named) || b.score - a.score);
      }
    };
    // A long list on a large catalog takes a while, so no one database transaction covers all of it.
    const starts = Array.from({ length: Math.ceil(rfq.lines.length / SEARCH_LINES) }, (_, i) => i * SEARCH_LINES);
    await Promise.all(
      starts.map((from) =>
        this.searches.run(() => this.tenancy.withTenant(params.tenantId, (tx) => findItems(tx, from), { timeoutMs: 60_000 })),
      ),
    );

    // Stage 4: the model orders the best of what search found and may raise doubts (§14.4). The best come
    // first, so an item that could be chosen is always among them.
    // It cannot select an item: a match is always decided by decideFromSearch.
    const toReview = pending.filter((p) => !p.decided && p.candidates.length > 0);
    const review = async (batch: Pending[]) => {
      try {
        const { output } = await this.llm.run<RerankOutput>(
          'rerank',
          {
            lines: batch.map((p) => ({
              lineNo: p.lineNo,
              rawText: p.rawText,
              attributes: p.attrs,
              candidates: p.candidates.slice(0, REVIEW_CANDIDATES).map((c, idx) => ({
                idShort: `c${idx + 1}`,
                sku: c.sku ?? '',
                name: c.name ?? '',
                specs: withoutSource(p.rows.find((r) => r.id === c.catalogItemId)?.specs),
              })),
            })),
          },
          { tenantId: params.tenantId, rfqId: rfq.id },
        );
        for (const r of output.results) {
          const p = batch.find((x) => x.lineNo === r.lineNo);
          if (!p) continue;
          const byShort = new Map(p.candidates.map((c, idx) => [`c${idx + 1}`, c]));
          const ranked = r.orderedIds.map((id) => byShort.get(id)).filter((c): c is DecisionCandidate => Boolean(c));
          const doubted = new Set(
            r.conflicts.map((c) => byShort.get(c.idShort)?.catalogItemId).filter((id): id is string => Boolean(id)),
          );
          const rest = p.candidates.filter((c) => !ranked.includes(c));
          p.decided = decideFromSearch([...new Set(ranked), ...rest], doubted, p.sameWording);
        }
      } catch (err) {
        // The decision below needs no model. The order of suggestions and any doubt the model had are lost.
        logJson('warn', 'Suggestions were not reviewed by the model', { rfqId: rfq.id, lines: batch.length, err: (err as Error).message });
      }
    };
    const batches = Array.from({ length: Math.ceil(toReview.length / REVIEW_LINES) }, (_, i) => toReview.slice(i * REVIEW_LINES, (i + 1) * REVIEW_LINES));
    await Promise.all(batches.map((batch) => this.reviews.run(() => review(batch))));

    const finalResults: MatchResult[] = pending.map((p) => {
      const d = p.decided ?? decideFromSearch(p.candidates, undefined, p.sameWording);
      return {
        lineNo: p.lineNo,
        chosen: d.chosen,
        alternatives: d.alternatives,
        confidence: d.confidence,
        relaxedTier: p.tierUsed !== null && p.tierUsed > 1 ? p.tierUsed : null,
        decision: d.decision,
        reason: p.unknownPartNumber ? `Part number ${p.unknownPartNumber} is not in the catalog. ${d.reason}` : d.reason,
      };
    });

    return finalResults;
  }

  /**
   * Learning on quote approval (§14.6). Called inside the approval transaction.
   * Remembers the buyer's wording and part number for the item the rep ended up with.
   */
  async recordApprovalLearning(
    tx: TenantTx,
    params: {
      tenantId: string;
      customerId: string | null;
      userId: string;
      rfqId: string | null;
      lines: Array<{
        rfq_line_id: string | null;
        catalog_item_id: string | null;
        match_evidence: unknown;
      }>;
    },
  ): Promise<void> {
    if (!params.customerId || !params.rfqId) return;
    const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
    const pack = loadDefaultPack(settings?.vertical_pack ?? 'fasteners');
    const rfqLines = new Map(
      (await tx.rfqLine.findMany({ where: { rfq_id: params.rfqId } })).map((l) => [l.id, l]),
    );
    const matchRun = await tx.stageRun.findFirst({
      where: { rfq_id: params.rfqId, stage: 'match.lines', status: 'ok' },
      orderBy: { attempt: 'desc' },
    });
    const drafted = new Map(
      ((matchRun?.output ?? []) as unknown as MatchResult[]).map((m) => [m.lineNo, m.chosen?.catalogItemId ?? null]),
    );

    const learned = params.lines.flatMap((line) => {
      const asked = line.rfq_line_id ? rfqLines.get(line.rfq_line_id) : undefined;
      const itemId = line.catalog_item_id;
      if (!asked || !itemId) return [];
      // An approved substitution is a one-off. Remembering it would turn it into the default.
      if (hasConflict(line.match_evidence as Evidence[] | null)) return [];
      const partNumber = asked.part_number_raw ?? '';
      return [{ asked, itemId, rawNorm: aliasKey(asked, pack), partNumber, pnNorm: partNumber ? normId(partNumber) : '' }];
    });

    // Two approvals at the same moment may be about the same items. Both save in the same order, so
    // neither can hold what the other one needs next.
    const inOrder = (key: 'rawNorm' | 'pnNorm') =>
      learned.filter((l) => l[key]).sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : a.asked.line_no - b.asked.line_no));

    for (const { itemId, pnNorm, partNumber } of inOrder('pnNorm')) {
      await tx.$executeRaw`
        INSERT INTO public.customer_part_numbers
          (tenant_id, customer_id, part_number_norm, part_number_raw, catalog_item_id)
        VALUES
          (${params.tenantId}::uuid, ${params.customerId}::uuid, ${pnNorm}, ${partNumber}, ${itemId}::uuid)
        ON CONFLICT (tenant_id, customer_id, part_number_norm)
        DO UPDATE SET catalog_item_id = EXCLUDED.catalog_item_id
      `;
    }

    for (const { asked, itemId, rawNorm } of inOrder('rawNorm')) {
      const pickedByRep = drafted.get(asked.line_no) !== itemId;
      await tx.$executeRaw`
        INSERT INTO public.sku_aliases
          (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, usage_count, verified_by, status, last_used_at)
        VALUES
          (${params.tenantId}::uuid, ${params.customerId}::uuid, ${rawNorm}, ${itemId}::uuid,
           ${pickedByRep ? 'REP_CORRECTION' : 'REP_ACCEPT'}, ${pickedByRep ? 0.97 : 0.95}, 1, 1, ${params.userId}::uuid, 'active', now())
        ON CONFLICT (tenant_id, customer_id, raw_text_norm)
        DO UPDATE SET
          confirmations = CASE WHEN public.sku_aliases.catalog_item_id = EXCLUDED.catalog_item_id
                               THEN public.sku_aliases.confirmations + 1 ELSE 1 END,
          catalog_item_id = EXCLUDED.catalog_item_id,
          source = EXCLUDED.source,
          confidence = EXCLUDED.confidence,
          usage_count = public.sku_aliases.usage_count + 1,
          verified_by = EXCLUDED.verified_by,
          status = 'active',
          last_used_at = now(),
          updated_at = now()
      `;

      // Tenant-wide promotion check (§14.6): if >= 2 distinct customers map same rawNorm -> same item
      const distinctCusts = await tx.skuAlias.findMany({
        where: {
          raw_text_norm: rawNorm,
          catalog_item_id: itemId,
          customer_id: { not: null },
          status: 'active',
        },
        select: { customer_id: true },
        distinct: ['customer_id'],
      });
      if (distinctCusts.length >= 2) {
        await tx.$executeRaw`
          INSERT INTO public.sku_aliases
            (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, verified_by, status, last_used_at)
          VALUES
            (${params.tenantId}::uuid, NULL, ${rawNorm}, ${itemId}::uuid, 'REP_ACCEPT', 0.930, ${distinctCusts.length}, ${params.userId}::uuid, 'active', now())
          ON CONFLICT (tenant_id, customer_id, raw_text_norm)
          DO UPDATE SET
            confirmations = GREATEST(public.sku_aliases.confirmations, EXCLUDED.confirmations),
            status = CASE WHEN public.sku_aliases.catalog_item_id = EXCLUDED.catalog_item_id THEN 'active' ELSE 'conflict' END,
            updated_at = now()
        `;
      }
    }
  }

  /** History bootstrap from past quotes (§14.7): creates candidate HISTORICAL_PDF aliases; never seeds prices. */
  async bootstrapFromPastQuotes(params: {
    tenantId: string;
    entries: Array<{ customerId?: string | null; sku: string; buyerDescription: string }>;
  }): Promise<{ created: number }> {
    let created = 0;
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      const pack = loadDefaultPack(settings?.vertical_pack ?? 'fasteners');
      for (const e of params.entries) {
        const item = await tx.catalogItem.findFirst({
          where: { sku_norm: normId(e.sku), is_active: true },
        });
        if (!item) continue;
        const rawNorm = aliasKey({ raw_text: e.buyerDescription }, pack);
        if (!rawNorm) continue;

        await tx.$executeRaw`
          INSERT INTO public.sku_aliases
            (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, status)
          VALUES
            (${params.tenantId}::uuid, ${e.customerId ?? null}::uuid, ${rawNorm}, ${item.id}::uuid, 'HISTORICAL_PDF', 0.850, 0, 'active')
          ON CONFLICT (tenant_id, customer_id, raw_text_norm) DO NOTHING
        `;
        created++;
      }
    });
    return { created };
  }
}

