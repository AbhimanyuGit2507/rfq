import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { logJson } from '../../common/logger.js';
import { Evidence, MatchCandidate, MatchResult } from '@cd/contracts';
import type { RfqLine } from '@prisma/client';
import {
  DEFAULT_PACK,
  decideFromSearch,
  decideKnown,
  decidePicked,
  type Decision,
  type DecisionCandidate,
  describeEvidence,
  evidenceFor,
  hasConflict,
  isRetired,
  loadDefaultPack,
  type LoadedVerticalPack,
  offerFullest,
  offerRemembered,
  type ModelPick,
  openQuestions,
  unreadWords,
  withoutQuantity,
} from '@cd/vertical-packs';
import { CatalogSearchRow, CatalogService } from '../catalog/catalog.service.js';
import { MeaningService } from '../catalog/meaning.service.js';
import { ITEM_TEXT, inOrder, itemText } from '../catalog/order.js';
import { normId } from '../catalog/normalise.js';
import { RerankOutput } from '../llm/llm.types.js';
import { LlmService } from '../llm/llm.service.js';
import { type Guess, isSpotCheck, isSure } from '../learning/learner.js';
import { KnowledgeService } from '../knowledge/knowledge.service.js';
import { LearningService } from '../learning/learning.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { AtMost } from '../../common/turns.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { lockRfqStage } from '../understanding/rfq-lock.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import { inTurn } from '../understanding/turns.js';
import { CUSTOMERS_FOR_SHARED, customersWhoMean } from './customer-memory.service.js';
import { aliasKey, changesTheItem, factsOutside, isOfAnother, isShortNumber, itemWithSameWording, typedNumbers, withMaker } from './match-inputs.js';
import { indexWordings } from './similar-wording.js';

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
  said: { unread: readonly string[]; line: string } = { unread: [], line: '' },
): DecisionCandidate {
  const evidence = evidenceFor(requested, item, pack, said.unread, said.line);
  return {
    catalogItemId: item.id,
    score,
    stage,
    ...(tier !== undefined ? { tier } : {}),
    sku: item.sku,
    name: item.name,
    ...(isRetired(item) ? { retired: true } : {}),
    evidence,
    conflicts: evidence
      .filter((e) => e.state === 'conflict')
      .map((e) => ({ attribute: e.attribute, requested: e.requested ?? '', item: e.item ?? '' })),
  };
}

/** What of a line is compared with an item: the words no rule reads, and the line itself, since a term may hold both kinds. */
const wordsOf = (p: { unread: readonly string[]; line: string }) => ({ unread: p.unread, line: p.line });

/** Lines searched in one transaction, and how many of those one worker runs side by side: each keeps a database processor busy. */
const SEARCH_LINES = 10;
const SEARCHES_AT_ONCE = 4;

/** Keeps one review request at a few thousand tokens. */
const REVIEW_LINES = 4;
/** Review requests one worker has out at the model at a time. */
const REVIEWS_AT_ONCE = 16;
const REVIEW_CANDIDATES = 10;

/** The items nearest in meaning that are suggested even if others have more of the words. */
const NEAR = 3;

/** Lines whose suggestions are put in order in one call, and how many such calls one worker has out. */
const ORDER_LINES = 10;
const ORDERS_AT_ONCE = 2;
/** From here on what the learner finds is worth suggesting, though not to be relied on. */
const WORTH_OFFERING = 0.5;
/** The most wordings of one customer that are looked through, the latest first. */
const WORDINGS_KEPT = 5_000;

/** The item comes in kinds, such as finishes or colors, and the buyer did not say which. Words the item does not have are what past quotes explain. */
const leavesVariantOpen = (evidence: DecisionCandidate['evidence']): boolean =>
  openQuestions(evidence).some((e) => e.state !== 'buyer_adds' && !(e.state === 'item_adds' && e.reliability === 'low'));

interface Learned {
  guess: Guess & { isSure: boolean };
  candidate: DecisionCandidate;
  use: NonNullable<MatchResult['learned']>['use'] | null;
}

/** What past quotes have for words like these comes first among the suggestions. Whether it is meant, a person says. */
function offerLearned(decision: Decision, candidate: DecisionCandidate, like: string): Decision {
  if (decision.decision === 'matched') return decision;
  return {
    decision: 'needs_choice',
    chosen: null,
    alternatives: [candidate, ...decision.alternatives.filter((a) => a.catalogItemId !== candidate.catalogItemId)].slice(0, 5),
    confidence: 0.5,
    reason: `Your past quotes have ${candidate.sku ?? 'this item'} for “${like}”`,
  };
}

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
  private readonly orders = new AtMost(ORDERS_AT_ONCE);

  constructor(
    private readonly tenancy: TenancyService,
    private readonly catalog: CatalogService,
    private readonly meanings: MeaningService,
    private readonly knowledge: KnowledgeService,
    private readonly llm: LlmService,
    private readonly sidecar: SidecarClient,
    private readonly learning: LearningService,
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
      return { rfq, packId: settings?.vertical_pack ?? DEFAULT_PACK };
    });

    if (!data) return [];
    if ('next' in data) {
      await this.queueNext(params, data.next);
      return [];
    }

    const { rfq, packId } = data;
    const startedAt = new Date();
    const finalResults = await this.proposeMatches({ tenantId: params.tenantId, rfq, packId, useWording: true });

    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if ((await lockRfqStage(tx, params.rfqId)) !== rfq.stage) return false;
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
      return true;
    });
    if (!saved) return this.matchLinesForRfq(params);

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

  /** For each line the one part number in it that the catalog or the customer's own list has. Asked for all lines at once. */
  private async typedPartNumbers(tx: TenantTx, lines: string[][], customerId: string | null, memoryOn: boolean): Promise<Array<string | null>> {
    const typed = [...new Set(lines.flat())];
    if (typed.length === 0) return lines.map(() => null);
    const norms = [...new Set(typed.map(normId))];
    const own = customerId
      ? await tx.customerPartNumber.findMany({
          where: { customer_id: customerId, part_number_norm: { in: norms }, ...(memoryOn ? {} : { source: 'LIST' }) },
          select: { part_number_norm: true },
        })
      : [];
    const items = await tx.catalogItem.findMany({
      where: { is_active: true, OR: [{ sku_norm: { in: norms } }, { mpn_norm: { in: norms } }, { upc: { in: typed } }] },
      select: { sku: true, mpn: true, sku_norm: true, mpn_norm: true, upc: true },
    });
    const known = new Set([...items.flatMap((i) => [i.sku_norm, i.mpn_norm, i.upc]), ...own.map((o) => o.part_number_norm)]);
    const asWritten = new Set(items.flatMap((i) => [i.sku, i.mpn]).map((n) => n?.toUpperCase()));
    return lines.map((numbers) => {
      const found = numbers.filter((t) => (isShortNumber(t) ? asWritten.has(t.toUpperCase()) : known.has(normId(t)) || known.has(t)));
      return new Set(found.map(normId)).size === 1 ? found[0]! : null;
    });
  }

  /** What each line of a request would match, without saving anything. */
  async proposeMatches(params: {
    tenantId: string;
    rfq: RequestToMatch;
    packId: string;
    useWording: boolean;
    /** Off when the lines are ones it may have learned from, so that it is not tested on what it was told. */
    useLearner?: boolean;
  }): Promise<MatchResult[]> {
    const { rfq, packId } = params;
    const terms = await this.knowledge.termsOf(params.tenantId);
    const pack: LoadedVerticalPack = { ...loadDefaultPack(packId), terms };

    type Pending = {
      lineNo: number;
      rawText: string;
      /** What the buyer asked for, without how many. */
      asked: string;
      attrs: Record<string, unknown>;
      /** How many words of the line say what it is, where no rules of a trade read it. */
      words: number;
      decided: Decision | null;
      candidates: DecisionCandidate[];
      /** The same candidates, best suggestion first. */
      ordered: DecisionCandidate[] | null;
      reviewed: DecisionCandidate[] | null;
      doubted: ReadonlySet<string>;
      remembered: { candidate: DecisionCandidate; wording: string } | null;
      /** What was given for the same words once, with something left open. Kept unless the words alone name that very item. */
      once: Decision | null;
      rows: CatalogSearchRow[];
      tierUsed: number | null;
      sameWording: string | null;
      /** The line as it is compared with an item: without how many and without its place in the list. */
      line: string;
      /** The item the model says is meant, with its proof. */
      said: (Omit<ModelPick, 'pick'> & { pick: string | null }) | null;
      unknownPartNumber: string | null;
      /** The words of the line that no rule reads. */
      unread: string[];
      /** Items that this wording is not to mean, or only sometimes: the cross-reference is switched off or disputed. */
      disputed: string[];
      /** What the company's own past quotes say. */
      learned: Learned | null;
    };
    const pending: Pending[] = rfq.lines.map((line) => ({
      lineNo: line.line_no,
      rawText: line.raw_text,
      asked: line.description_raw || withoutQuantity(line, pack),
      attrs: (line.attributes ?? {}) as Record<string, unknown>,
      words: 0,
      decided: null,
      candidates: [],
      ordered: null,
      reviewed: null,
      doubted: new Set(),
      remembered: null,
      once: null,
      rows: [],
      tierUsed: null,
      sameWording: null,
      line: withoutQuantity(line, pack),
      said: null,
      unknownPartNumber: null,
      unread: [],
      disputed: [],
      learned: null,
    }));

    const memory = await this.memoryOf(params.tenantId, rfq.customer_id);

    /** What no part number and no confirmed wording settled. */
    type Open = { entry: Pending; line: (typeof rfq.lines)[number]; key: string; partNumber: string };
    const findKnown = async (tx: TenantTx, from: number): Promise<Open[]> => {
      const open: Open[] = [];
      const asRead = rfq.lines.slice(from, from + SEARCH_LINES);
      const isMarked = asRead.map((l) => !!l.part_number_raw?.trim() && !isOfAnother(l.part_number_raw.trim(), l.raw_text));
      const typed = await this.typedPartNumbers(tx, asRead.map((l, k) => (isMarked[k] ? [] : typedNumbers(l, pack))), rfq.customer_id, memory.on);
      for (const [k, read] of asRead.entries()) {
        const line = isMarked[k] ? read : { ...read, part_number_raw: typed[k]! };
        const entry = pending[from + k]!;
        const attrs = entry.attrs;
        const unread = unreadWords(line, pack);
        entry.unread = unread;
        const words = wordsOf(entry);
        entry.words = attrs.product === undefined ? new Set(unread).size : 0;
        const pnRaw = line.part_number_raw?.trim() ?? '';

        // Stage 1: the buyer named an item (their own part number, our SKU, the maker's number, a UPC)
        const exact: DecisionCandidate[] = [];
        if (pnRaw) {
          const pnNorm = normId(pnRaw);
          const cpn = rfq.customer_id
            ? await tx.customerPartNumber.findFirst({
                where: { customer_id: rfq.customer_id, part_number_norm: pnNorm, ...(memory.on ? {} : { source: 'LIST' }) },
                include: { catalog_item: true },
              })
            : null;
          const items = cpn?.catalog_item.is_active
            ? [cpn.catalog_item]
            : await tx.catalogItem.findMany({
                where: { is_active: true, OR: [{ sku_norm: pnNorm }, { mpn_norm: pnNorm }, { upc: pnRaw }] },
                take: 5,
              });
          let facts = attrs;
          if (items.length === 0) {
            // "Ridge Union 058601": the maker's name and number in one cell. Both have to be the item's.
            const byMaker = await tx.catalogItem.findMany({
              where: { is_active: true, brand: { not: null }, mpn_norm: { in: withMaker.numbers(pnRaw).map(normId) } },
              take: 50,
            });
            items.push(...byMaker.filter((i) => withMaker.names(pnRaw, i)).slice(0, 5));
            if (items.length > 0) facts = factsOutside(pnRaw, line, attrs, pack);
          }
          const live = items.filter((i) => !isRetired(i));
          exact.push(...(live.length > 0 ? live : items).map((i) => toCandidate(i, facts, pack, 'EXACT', 1, undefined, words)));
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
        const known = rfq.customer_id && memory.on
          ? await tx.skuAlias.findFirst({ where: { customer_id: rfq.customer_id, raw_text_norm: key, status: { in: ['active', 'retired'] } }, include })
          : null;
        const own = known?.status === 'active' ? known : null;
        const general = own ? null : await tx.skuAlias.findFirst({ where: { customer_id: null, raw_text_norm: key, status: 'active' }, include });
        // Switched off for this customer, it is not used for them because others mean the same item by it either.
        const disputed = params.useWording
          ? await tx.skuAlias.findMany({
              where: { raw_text_norm: key, status: { in: ['conflict', 'retired'] }, OR: [{ customer_id: null }, { customer_id: rfq.customer_id }] },
              select: { catalog_item_id: true },
            })
          : [];
        entry.disputed = disputed.map((d) => d.catalog_item_id);
        const alias = own ?? (general && general.catalog_item_id === known?.catalog_item_id ? null : general);
        if (params.useWording && alias?.catalog_item.is_active) {
          const candidate = toCandidate(alias.catalog_item, attrs, pack, own ? 'ALIAS_CUSTOMER' : 'ALIAS_TENANT', 1, undefined, words);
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
            entry.once = {
              decision: 'needs_choice',
              chosen: null,
              alternatives: [candidate],
              confidence: 0.5,
              reason: `This customer used the same wording once before, but ${describeEvidence(open[0]!)}`,
            };
          }
          if (trusted) {
            entry.decided = own
              ? decideKnown(candidate, 0.97, 'This customer used the same wording before')
              : decideKnown(candidate, 0.93, 'Other customers used the same wording for this item');
            continue;
          }
        }

        open.push({ entry, line, key, partNumber: pnRaw });
      }
      return open;
    };

    // Stage 3: search
    const search = async (tx: TenantTx, open: Open[], meanings: Array<string | null>) => {
      for (const [k, { entry, line, key, partNumber }] of open.entries()) {
        const { attrs } = entry;
        const words = wordsOf(entry);
        const cleaned = pack.cleanQueryText(line.description_raw || line.raw_text);
        const { candidates, tierUsed } = await this.catalog.tieredRetrievalInTx(tx, {
          tenantId: params.tenantId,
          cleanedQuery: cleaned || line.raw_text,
          terms,
          extractedAttrs: attrs,
          packId,
          limit: 25,
          meaning: meanings[k],
        });
        entry.rows = candidates;
        entry.tierUsed = tierUsed;
        // A part number we do not know may be for something else, whatever the words say.
        const named = itemWithSameWording(line, candidates);
        entry.sameWording = entry.unknownPartNumber ? null : named;
        const wordsProveNothing = entry.unknownPartNumber !== null;
        entry.candidates = candidates
          .map((c) => ({ ...toCandidate(c, attrs, pack, 'RETRIEVAL', c.rrf, c.tier ?? tierUsed, words), ...((c.meaning_place ?? NEAR + 1) <= NEAR ? { meant: c.is_alike ? ('alike' as const) : ('nearest' as const) } : {}) }))
          .map((c) => (wordsProveNothing ? { ...c, evidence: c.evidence.filter((e) => e.attribute !== 'wording' || e.state !== 'match') } : c))
          // Nor does a size and a material, where not even the product was read.
          .map((c) => (wordsProveNothing && attrs.product === undefined ? { ...c, evidence: [...c.evidence, { attribute: 'wording', state: 'buyer_adds' as const, requested: partNumber, item: null, reliability: 'high' as const }] } : c))
          .sort((a, b) => a.conflicts.length - b.conflicts.length || Number(b.catalogItemId === named) - Number(a.catalogItemId === named) || b.score - a.score);

        // Nearly the wording this customer confirmed before. Two items for it settle nothing.
        const alike = params.useWording ? memory.wordedLike(key) : [];
        if (new Set(alike.map((a) => a.catalog_item_id)).size === 1) {
          const { catalog_item_id: id, raw_text_norm: wording } = alike[0]!;
          const item = await tx.catalogItem.findFirst({ where: { id, is_active: true } });
          if (item) entry.remembered = { candidate: toCandidate(item, attrs, pack, 'ALIAS_CUSTOMER', 1, undefined, words), wording };
        }
      }
    };
    // A long list on a large catalog takes a while, so no one database transaction covers all of it.
    const starts = Array.from({ length: Math.ceil(rfq.lines.length / SEARCH_LINES) }, (_, i) => i * SEARCH_LINES);
    await Promise.all(
      starts.map((from) =>
        this.searches.run(async () => {
          const open = await this.tenancy.withTenant(params.tenantId, (tx) => findKnown(tx, from), { timeoutMs: 60_000 });
          if (open.length === 0) return;
          const meanings = await this.meanings.forSearch(params.tenantId, open.map((o) => o.entry.asked));
          await this.tenancy.withTenant(params.tenantId, (tx) => search(tx, open, meanings), { timeoutMs: 60_000 });
        }),
      ),
    );

    if (params.useWording && params.useLearner !== false) await this.askLearner(params.tenantId, rfq, pack, pending);

    // Stage 4: the model orders the best of what search found and may raise doubts (§14.4). The best come
    // first, so an item that could be chosen is always among them. It also names the item it thinks is meant,
    // which counts only if code finds every word of the buyer proven (decidePicked, ADR-047).
    const toReview = pending.filter((p) => !p.decided && p.candidates.length > 0);
    const shown = toReview.flatMap((p) => p.candidates.slice(0, REVIEW_CANDIDATES).map((c) => c.catalogItemId));
    // Off when old requests are tried again, whose own answers would be among them.
    const askedAs = params.useWording && shown.length > 0 ? await this.tenancy.withTenant(params.tenantId, (tx) => this.knowledge.askedAs(tx, rfq.customer_id, shown)) : new Map<string, string[]>();
    const review = async (batch: Pending[]) => {
      try {
        const { output } = await this.llm.run<RerankOutput>(
          'rerank',
          {
            lines: batch.map((p) => ({
              lineNo: p.lineNo,
              rawText: p.rawText,
              attributes: p.attrs,
              terms: terms.about(p.line),
              candidates: p.candidates.slice(0, REVIEW_CANDIDATES).map((c, idx) => ({
                idShort: `c${idx + 1}`,
                sku: c.sku ?? '',
                name: c.name ?? '',
                specs: withoutSource(p.rows.find((r) => r.id === c.catalogItemId)?.specs),
                ...(askedAs.has(c.catalogItemId) ? { askedAs: askedAs.get(c.catalogItemId) } : {}),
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
          p.reviewed = [...new Set(ranked), ...rest];
          p.doubted = doubted;
          const idOf = (id: string) => byShort.get(id)?.catalogItemId;
          const pick = r.pick ? (idOf(r.pick) ?? null) : null;
          p.said = { pick: pick && !doubted.has(pick) ? pick : null, proof: r.proof, ask: r.ask, alsoFits: r.alsoFits.map(idOf).filter((id): id is string => Boolean(id)) };
        }
      } catch (err) {
        // The decision below needs no model. The order of suggestions and any doubt the model had are lost.
        logJson('warn', 'Suggestions were not reviewed by the model', { rfqId: rfq.id, lines: batch.length, err: (err as Error).message });
      }
    };
    const batches = Array.from({ length: Math.ceil(toReview.length / REVIEW_LINES) }, (_, i) => toReview.slice(i * REVIEW_LINES, (i + 1) * REVIEW_LINES));
    await Promise.all([this.putInOrder(toReview, rfq.id), ...batches.map((batch) => this.reviews.run(() => review(batch)))]);

    const finalResults: MatchResult[] = pending.map((p) => {
      const best = p.ordered ?? p.reviewed ?? p.candidates;
      const bySearch = p.decided ?? offerFullest(decideFromSearch(best, p.doubted, p.sameWording, p.words), p.line, best, p.rows, terms);
      // What the rules of a trade read in the line, they also decide. Everything else the model may name, with proof.
      const byModel = !p.decided && p.said && p.attrs.product === undefined && !p.unknownPartNumber;
      const found = byModel ? decidePicked(bySearch, p.line, best, p.rows, p.said!, terms) : bySearch;
      const byWords = p.remembered ? offerRemembered(found, p.remembered) : found;
      const byOnce = p.once && byWords.chosen?.catalogItemId !== p.once.alternatives[0]!.catalogItemId ? p.once : byWords;
      const isOffered = p.learned?.use === 'offered' && !p.decided && !p.once && !p.remembered;
      const d = isOffered ? offerLearned(byOnce, p.learned!.candidate, p.learned!.guess.like) : byOnce;
      return {
        lineNo: p.lineNo,
        chosen: d.chosen,
        alternatives: d.alternatives,
        confidence: d.confidence,
        relaxedTier: p.tierUsed !== null && p.tierUsed > 1 ? p.tierUsed : null,
        decision: d.decision,
        reason: p.unknownPartNumber ? `Part number ${p.unknownPartNumber} is not in your items. ${d.reason}` : d.reason,
        ...(found.unsure ? { unsure: found.unsure } : {}),
        ...(p.learned?.use && (p.learned.use !== 'offered' || p.learned.guess.isSure) ? { learned: { itemId: p.learned.guess.itemId, use: p.learned.use } } : {}),
      };
    });

    return finalResults;
  }

  /**
   * Asks what the company's own past quotes say about the lines that are still open (ADR-048). It fills in a line
   * only when it has passed its test, somebody allowed it, nothing contradicts the item, and search did not find
   * another one. Everything else it says is a suggestion, or is only written down to be compared later.
   */
  private async askLearner(
    tenantId: string,
    rfq: RequestToMatch,
    pack: LoadedVerticalPack,
    pending: Array<{ lineNo: number; line: string; attrs: Record<string, unknown>; words: number; unread: string[]; disputed: string[]; decided: Decision | null; once: Decision | null; candidates: DecisionCandidate[]; sameWording: string | null; unknownPartNumber: string | null; learned: Learned | null }>,
  ): Promise<void> {
    const open = pending.filter((p) => !p.decided);
    if (open.length === 0) return;
    const learner = await this.learning.inUse(tenantId).catch((err: unknown) => {
      // Without it the lines are matched as they were before there was one.
      logJson('warn', 'The learner could not be asked', { rfqId: rfq.id, err: (err as Error).message });
      return null;
    });
    if (!learner) return;
    const lineOf = new Map(rfq.lines.map((l) => [l.line_no, l]));
    const guesses = open.flatMap((p) => {
      const guess = learner.guess(aliasKey(lineOf.get(p.lineNo)!, pack), rfq.customer_id);
      return guess && !p.disputed.includes(guess.itemId) ? [{ p, guess }] : [];
    });
    if (guesses.length === 0) return;
    const items = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.catalogItem.findMany({ where: { is_active: true, id: { in: [...new Set(guesses.map((g) => g.guess.itemId))] } } }),
    );
    for (const { p, guess } of guesses) {
      const item = items.find((i) => i.id === guess.itemId);
      if (!item || isRetired(item)) continue;
      const candidate = toCandidate(item, p.attrs, pack, 'LEARNED', guess.sureness, undefined, wordsOf(p));
      if (hasConflict(candidate.evidence)) continue;
      // A part number nobody knows may be for something else. What a customer said once is asked about once more. And
      // what others leave out, such as a finish, this customer may mean differently.
      const isMeant = guess.own || !leavesVariantOpen(candidate.evidence);
      const sure = isSure(guess, learner.proof) && isMeant && !p.unknownPartNumber && !p.once;
      const learned: Learned = { guess: { ...guess, isSure: sure }, candidate, use: guess.sureness >= WORTH_OFFERING ? 'offered' : null };
      p.learned = learned;
      if (!sure) continue;
      const bySearch = decideFromSearch(p.candidates, undefined, p.sameWording, p.words);
      if (bySearch.decision === 'matched' && bySearch.chosen!.catalogItemId === item.id) {
        learned.use = 'watched';
      } else if (learner.fills && rfq.id && isSpotCheck(rfq.id, p.lineNo)) {
        learned.use = 'check';
      } else if (learner.fills && bySearch.decision === 'matched') {
        p.decided = {
          decision: 'needs_choice',
          chosen: null,
          alternatives: [candidate, bySearch.chosen!],
          confidence: 0.5,
          reason: `Your past quotes have ${candidate.sku} for “${guess.like}”, but the words fit ${bySearch.chosen!.sku} too`,
        };
      } else if (learner.fills) {
        learned.use = 'filled';
        p.decided = decideKnown(candidate, 0.95, `Your past quotes have this item for “${guess.like}”`);
      }
    }
  }

  /** What a customer's confirmed quotes taught us, unless that is switched off for them. */
  private async memoryOf(tenantId: string, customerId: string | null) {
    const nothing = { on: true, wordedLike: () => [] };
    if (!customerId) return nothing;
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const customer = await tx.customer.findUnique({ where: { id: customerId }, select: { memory_on: true } });
      if (customer?.memory_on === false) return { ...nothing, on: false };
      const confirmed = await tx.skuAlias.findMany({
        where: { customer_id: customerId, status: 'active', confirmations: { gt: 0 } },
        select: { raw_text_norm: true, catalog_item_id: true },
        orderBy: { updated_at: 'desc' },
        take: WORDINGS_KEPT,
      });
      return { on: true, wordedLike: indexWordings(confirmed) };
    });
  }

  /**
   * Puts the suggestions of each line in order with the small model beside the document reader (ADR-034). It
   * only orders: what is chosen does not depend on the order. Without it the order stays as it was.
   */
  private async putInOrder(
    lines: Array<{ asked: string; candidates: DecisionCandidate[]; ordered: DecisionCandidate[] | null; rows: CatalogSearchRow[]; sameWording: string | null }>,
    rfqId: string | undefined,
  ): Promise<void> {
    // Nobody has to pick on a line that is settled, so its suggestions can stay as they are.
    const open = lines.filter((l) => l.candidates.length > 1 && decideFromSearch(l.candidates, undefined, l.sameWording).decision !== 'matched');
    const parts = Array.from({ length: Math.ceil(open.length / ORDER_LINES) }, (_, i) => open.slice(i * ORDER_LINES, (i + 1) * ORDER_LINES));
    let away = false;
    await Promise.all(
      parts.map((part) =>
        this.orders.run(async () => {
          if (away) return;
          try {
            const scores = await this.sidecar.likeness(
              part.map((l) => {
                const textOf = new Map(l.rows.map((r) => [r.id, itemText(r)]));
                return { text: l.asked.slice(0, ITEM_TEXT), items: l.candidates.map((c) => textOf.get(c.catalogItemId) ?? c.name ?? '') };
              }),
            );
            part.forEach((l, i) => {
              l.ordered = inOrder(l.candidates, scores[i]!, new Map(l.rows.map((r) => [r.id, r.meaning_place])));
            });
          } catch (err) {
            away = true;
            logJson('warn', 'Suggestions were not put in order', { rfqId, err: (err as Error).message });
          }
        }),
      ),
    );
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
        match_stage: string | null;
        match_evidence: unknown;
      }>;
    },
  ): Promise<void> {
    if (!params.customerId || !params.rfqId) return;
    const customer = await tx.customer.findUnique({ where: { id: params.customerId }, select: { memory_on: true } });
    if (!customer?.memory_on) return;
    const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
    const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);
    const rfqLines = new Map(
      (await tx.rfqLine.findMany({ where: { rfq_id: params.rfqId } })).map((l) => [l.id, l]),
    );
    const matchRun = await tx.stageRun.findFirst({
      where: { rfq_id: params.rfqId, stage: 'match.lines', status: 'ok' },
      orderBy: { attempt: 'desc' },
    });
    const proposed = (matchRun?.output ?? []) as unknown as MatchResult[];
    const drafted = new Map(proposed.map((m) => [m.lineNo, m.chosen?.catalogItemId ?? null]));

    const learned = params.lines.flatMap((line) => {
      const asked = line.rfq_line_id ? rfqLines.get(line.rfq_line_id) : undefined;
      const itemId = line.catalog_item_id;
      if (!asked || !itemId) return [];
      // An approved substitution is a one-off. Remembering it would turn it into the default.
      if (line.match_stage === 'SUBSTITUTE' || hasConflict(line.match_evidence as Evidence[] | null)) return [];
      const partNumber = asked.part_number_raw ?? '';
      return [{ asked, itemId, byItself: line.match_stage === 'LEARNED', rawNorm: aliasKey(asked, pack), partNumber, pnNorm: partNumber ? normId(partNumber) : '' }];
    });

    await this.learning.record(tx, {
      tenantId: params.tenantId,
      customerId: params.customerId,
      rfqId: params.rfqId,
      proposed,
      lines: learned.map((l) => ({ lineId: l.asked.id, lineNo: l.asked.line_no, wording: l.rawNorm, itemId: l.itemId, byItself: l.byItself })),
    });

    await this.knowledge.record(tx, {
      tenantId: params.tenantId,
      rfqId: params.rfqId,
      proposed,
      approved: learned.map((l) => ({ lineNo: l.asked.line_no, itemId: l.itemId })),
    });

    // Two approvals at the same moment may be about the same items. Both save in the same order, so
    // neither can hold what the other one needs next.
    const inOrder = (key: 'rawNorm' | 'pnNorm') =>
      learned.filter((l) => l[key]).sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : a.asked.line_no - b.asked.line_no));

    for (const { itemId, pnNorm, partNumber } of inOrder('pnNorm')) {
      await tx.$executeRaw`
        INSERT INTO public.customer_part_numbers
          (tenant_id, customer_id, part_number_norm, part_number_raw, catalog_item_id, source)
        VALUES
          (${params.tenantId}::uuid, ${params.customerId}::uuid, ${pnNorm}, ${partNumber}, ${itemId}::uuid, 'LEARNED')
        ON CONFLICT (tenant_id, customer_id, part_number_norm)
        DO UPDATE SET catalog_item_id = EXCLUDED.catalog_item_id
        -- What the company's own list says about a number is only changed by a list.
        WHERE public.customer_part_numbers.source = 'LEARNED'
      `;
    }

    for (const { asked, itemId, rawNorm, byItself } of inOrder('rawNorm')) {
      // Filled in by the learner and left as it was: that is its own answer, not one more person's word for it.
      if (byItself) continue;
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
          -- Somebody switched this off on purpose, so only another answer brings the wording back.
          status = CASE WHEN public.sku_aliases.status = 'retired' AND public.sku_aliases.catalog_item_id = EXCLUDED.catalog_item_id
                        THEN 'retired' ELSE 'active' END,
          last_used_at = now(),
          updated_at = now()
      `;

      // Tenant-wide promotion check (§14.6): if >= 2 distinct customers map same rawNorm -> same item
      const customers = await customersWhoMean(tx, rawNorm, itemId);
      if (customers >= CUSTOMERS_FOR_SHARED) {
        await tx.$executeRaw`
          INSERT INTO public.sku_aliases
            (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, verified_by, status, last_used_at)
          VALUES
            (${params.tenantId}::uuid, NULL, ${rawNorm}, ${itemId}::uuid, 'REP_ACCEPT', 0.930, ${customers}, ${params.userId}::uuid, 'active', now())
          ON CONFLICT (tenant_id, customer_id, raw_text_norm)
          DO UPDATE SET
            confirmations = GREATEST(public.sku_aliases.confirmations, EXCLUDED.confirmations),
            status = CASE WHEN public.sku_aliases.catalog_item_id <> EXCLUDED.catalog_item_id THEN 'conflict'
                          WHEN public.sku_aliases.status = 'retired' THEN 'retired' ELSE 'active' END,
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
      const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);
      const off = new Set((await tx.customer.findMany({ where: { memory_on: false }, select: { id: true } })).map((c) => c.id));
      for (const e of params.entries) {
        if (e.customerId && off.has(e.customerId)) continue;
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

