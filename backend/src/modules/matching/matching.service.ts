import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { MatchCandidate, MatchResult } from '@cd/contracts';
import { loadDefaultPack, LoadedVerticalPack } from '@cd/vertical-packs';
import { CatalogSearchRow, CatalogService } from '../catalog/catalog.service.js';
import { normAliasText, normId } from '../catalog/normalise.js';
import { RerankOutput } from '../llm/llm.types.js';
import { LlmService } from '../llm/llm.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';

function checkAttributeConflicts(
  requestedAttrs: Record<string, unknown>,
  itemSpecs: Record<string, unknown>,
  pack: LoadedVerticalPack,
): Array<{ attribute: string; requested: string; item: string; reliability: string }> {
  const conflicts: Array<{ attribute: string; requested: string; item: string; reliability: string }> = [];
  for (const attr of pack.spec.attributes) {
    const reqVal = requestedAttrs[attr.key];
    const itemVal = itemSpecs[attr.key];
    if (reqVal === undefined || reqVal === null || itemVal === undefined || itemVal === null) continue;
    if (attr.type === 'length' && typeof reqVal === 'number' && typeof itemVal === 'number') {
      const tol = Number(attr.tolerance) || 0.001;
      if (Math.abs(reqVal - itemVal) > tol) {
        conflicts.push({
          attribute: attr.key,
          requested: String(reqVal),
          item: String(itemVal),
          reliability: attr.reliability,
        });
      }
    } else if (String(reqVal).toLowerCase() !== String(itemVal).toLowerCase()) {
      conflicts.push({
        attribute: attr.key,
        requested: String(reqVal),
        item: String(itemVal),
        reliability: attr.reliability,
      });
    }
  }
  return conflicts;
}

@Injectable()
export class MatchingService {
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
      if (!rfq || (rfq.stage !== 'customers.resolve' && rfq.stage !== 'understand.extract')) {
        return null;
      }
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      return { rfq, packId: settings?.vertical_pack ?? 'fasteners' };
    });

    if (!data) return [];

    const { rfq, packId } = data;
    const pack = loadDefaultPack(packId);
    const startedAt = new Date();

    const intermediate: Array<{
      lineNo: number;
      rawText: string;
      attrs: Record<string, unknown>;
      resolved: MatchResult | null;
      candidates: Array<CatalogSearchRow & { conflicts: Array<{ attribute: string; requested: string; item: string; reliability: string }> }>;
      tierUsed: number;
    }> = [];

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      for (const line of rfq.lines) {
        const attrs = (line.attributes ?? {}) as Record<string, unknown>;
        const pnRaw = line.part_number_raw?.trim() ?? '';
        const aliasNorm = normAliasText(line.description_raw || line.raw_text, pack.spec.noise_words);

        // Stage 1: Exact identifier (customer_part_numbers, sku_norm, mpn_norm, upc)
        let exactItems: Array<{ id: string; specs: unknown; specs_overrides: unknown }> = [];
        if (pnRaw) {
          const pnNorm = normId(pnRaw);
          if (rfq.customer_id) {
            const cpn = await tx.customerPartNumber.findFirst({
              where: { customer_id: rfq.customer_id, part_number_norm: pnNorm },
              include: { catalog_item: true },
            });
            if (cpn && cpn.catalog_item.is_active) {
              exactItems = [cpn.catalog_item];
            }
          }
          if (exactItems.length === 0) {
            exactItems = await tx.catalogItem.findMany({
              where: {
                is_active: true,
                OR: [{ sku_norm: pnNorm }, { mpn_norm: pnNorm }, { upc: pnRaw }],
              },
              take: 5,
            });
          }
        }

        if (exactItems.length === 1) {
          const item = exactItems[0]!;
          const mergedSpecs = {
            ...((item.specs as Record<string, unknown>) ?? {}),
            ...((item.specs_overrides as Record<string, unknown>) ?? {}),
          };
          const conflicts = checkAttributeConflicts(attrs, mergedSpecs, pack);
          const hardConflict = conflicts.some((c) => c.reliability === 'high');
          if (!hardConflict) {
            intermediate.push({
              lineNo: line.line_no,
              rawText: line.raw_text,
              attrs,
              resolved: {
                lineNo: line.line_no,
                chosen: {
                  catalogItemId: item.id,
                  score: 1,
                  stage: 'EXACT',
                  conflicts: conflicts.map(({ attribute, requested, item: it }) => ({
                    attribute,
                    requested,
                    item: it,
                  })),
                },
                alternatives: [],
                confidence: conflicts.length > 0 ? 0.5 : 0.99,
                relaxedTier: null,
              },
              candidates: [],
              tierUsed: 0,
            });
            continue;
          }
        }

        // Stage 2: Alias memory (customer first, then tenant-wide)
        let aliasMatch = rfq.customer_id
          ? await tx.skuAlias.findFirst({
              where: { customer_id: rfq.customer_id, raw_text_norm: aliasNorm, status: 'active' },
              include: { catalog_item: true },
            })
          : null;
        let aliasStage: 'ALIAS_CUSTOMER' | 'ALIAS_TENANT' = 'ALIAS_CUSTOMER';

        if (!aliasMatch) {
          aliasMatch = await tx.skuAlias.findFirst({
            where: { customer_id: null, raw_text_norm: aliasNorm, status: 'active' },
            include: { catalog_item: true },
          });
          aliasStage = 'ALIAS_TENANT';
        }

        if (aliasMatch && aliasMatch.catalog_item.is_active) {
          const verified =
            aliasStage === 'ALIAS_CUSTOMER' ||
            aliasMatch.confirmations >= 2 ||
            aliasMatch.verified_by !== null;
          if (verified || aliasMatch.source === 'HISTORICAL_PDF') {
            const mergedSpecs = {
              ...((aliasMatch.catalog_item.specs as Record<string, unknown>) ?? {}),
              ...((aliasMatch.catalog_item.specs_overrides as Record<string, unknown>) ?? {}),
            };
            const conflicts = checkAttributeConflicts(attrs, mergedSpecs, pack);
            const hardConflict = conflicts.some((c) => c.reliability === 'high');
            if (!hardConflict) {
              const conf =
                aliasMatch.source === 'HISTORICAL_PDF' && aliasMatch.confirmations === 0
                  ? 0.85
                  : aliasStage === 'ALIAS_CUSTOMER'
                    ? 0.97
                    : 0.93;
              intermediate.push({
                lineNo: line.line_no,
                rawText: line.raw_text,
                attrs,
                resolved: {
                  lineNo: line.line_no,
                  chosen: {
                    catalogItemId: aliasMatch.catalog_item_id,
                    score: 1,
                    stage: aliasStage,
                    conflicts: conflicts.map(({ attribute, requested, item: it }) => ({
                      attribute,
                      requested,
                      item: it,
                    })),
                  },
                  alternatives: [],
                  confidence: conflicts.length > 0 ? 0.5 : conf,
                  relaxedTier: null,
                },
                candidates: [],
                tierUsed: 0,
              });
              continue;
            }
          }
        }

        // Stage 3: Tiered retrieval
        const cleaned = pack.cleanQueryText(line.description_raw || line.raw_text);
        const { candidates, tierUsed } = await this.catalog.tieredRetrievalInTx(tx, {
          tenantId: params.tenantId,
          cleanedQuery: cleaned || line.raw_text,
          extractedAttrs: attrs,
          packId,
          limit: 25,
        });

        // Candidate post-processing (§14.3): penalize hard conflicts
        const postProcessed = candidates
          .map((c) => {
            const mergedSpecs = { ...(c.specs ?? {}), ...(c.specs_overrides ?? {}) };
            const conflicts = checkAttributeConflicts(attrs, mergedSpecs, pack);
            return { ...c, conflicts };
          })
          .sort((a, b) => {
            const aHard = a.conflicts.filter((c) => c.reliability === 'high').length;
            const bHard = b.conflicts.filter((c) => c.reliability === 'high').length;
            if (aHard !== bHard) return aHard - bHard;
            return b.rrf - a.rrf;
          });

        intermediate.push({
          lineNo: line.line_no,
          rawText: line.raw_text,
          attrs,
          resolved: null,
          candidates: postProcessed,
          tierUsed,
        });
      }
    });

    // Stage 4: Batched rerank for unresolved lines (≤ 10 lines/call, §14.4)
    const unresolved = intermediate.filter((x) => x.resolved === null && x.candidates.length > 0);
    const rerankMap = new Map<number, { orderedIds: string[]; conflicts: Array<{ idShort: string; attribute: string; requested: string; item: string }> }>();

    for (let i = 0; i < unresolved.length; i += 10) {
      const batch = unresolved.slice(i, i + 10);
      const idMaps = new Map<number, Map<string, string>>();
      const promptLines = batch.map((u) => {
        const shortToUuid = new Map<string, string>();
        const cands = u.candidates.slice(0, 25).map((c, idx) => {
          const idShort = `c${idx + 1}`;
          shortToUuid.set(idShort, c.id);
          return { idShort, sku: c.sku, name: c.name, specs: c.specs };
        });
        idMaps.set(u.lineNo, shortToUuid);
        return { lineNo: u.lineNo, rawText: u.rawText, attributes: u.attrs, candidates: cands };
      });

      try {
        const { output } = await this.llm.run<RerankOutput>(
          'rerank',
          { lines: promptLines },
          { tenantId: params.tenantId, rfqId: params.rfqId },
        );
        for (const r of output.results) {
          const shortMap = idMaps.get(r.lineNo);
          if (!shortMap) continue;
          const validUuids = r.orderedIds
            .map((sid) => shortMap.get(sid))
            .filter((uid): uid is string => Boolean(uid));
          if (validUuids.length > 0) {
            rerankMap.set(r.lineNo, { orderedIds: validUuids, conflicts: r.conflicts });
          }
        }
      } catch {
        // Deterministic fallback handled below (§14.4)
      }
    }

    const finalResults: MatchResult[] = intermediate.map((entry) => {
      if (entry.resolved) return entry.resolved;
      if (entry.candidates.length === 0) {
        return {
          lineNo: entry.lineNo,
          chosen: null,
          alternatives: [],
          confidence: 0,
          relaxedTier: entry.tierUsed,
        };
      }

      const reranked = rerankMap.get(entry.lineNo);
      const byId = new Map(entry.candidates.map((c) => [c.id, c]));
      let ordered: typeof entry.candidates;
      let usedFallback = false;

      if (reranked && reranked.orderedIds.length > 0) {
        ordered = reranked.orderedIds
          .map((id) => byId.get(id))
          .filter((c): c is NonNullable<typeof c> => Boolean(c));
        for (const c of entry.candidates) {
          if (!ordered.some((o) => o.id === c.id)) ordered.push(c);
        }
      } else {
        ordered = entry.candidates;
        usedFallback = true;
      }

      const toCandidate = (c: (typeof entry.candidates)[number]): MatchCandidate => ({
        catalogItemId: c.id,
        score: c.rrf,
        stage: 'RETRIEVAL',
        tier: c.tier ?? entry.tierUsed,
        conflicts: c.conflicts.map(({ attribute, requested, item }) => ({
          attribute,
          requested,
          item,
        })),
      });

      const top = ordered[0]!;
      const second = ordered[1];
      const hasHighConflict = top.conflicts.some((c) => c.reliability === 'high');
      const rrfGap = second ? top.rrf - second.rrf : top.rrf;

      // Code-computed confidence (§14.5)
      let confidence = 0.72;
      if (hasHighConflict) {
        confidence = 0.45;
      } else if (usedFallback) {
        confidence = Math.min(0.7, 0.55 + Math.min(0.15, rrfGap * 10));
      } else if (top.conflicts.length === 0 && entry.tierUsed === 1 && rrfGap > 0.005) {
        confidence = 0.89;
      } else if (top.conflicts.length === 0) {
        confidence = 0.82;
      } else {
        confidence = 0.65;
      }

      return {
        lineNo: entry.lineNo,
        chosen: toCandidate(top),
        alternatives: ordered.slice(1, 4).map(toCandidate),
        confidence: Number(confidence.toFixed(3)),
        relaxedTier: entry.tierUsed > 1 ? entry.tierUsed : null,
      };
    });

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

    if (rfq.intent === 'PURCHASE_ORDER') {
      await this.ordersQueue.add(
        'orders.compare',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `orders:${params.tenantId}:${params.rfqId}` },
      );
    } else {
      await this.priceQueue.add(
        'price.draft',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `price:${params.tenantId}:${params.rfqId}` },
      );
    }

    return finalResults;
  }

  /** Learning on quote approval (§14.6). Called inside transaction on approval. */
  async recordApprovalLearning(
    tx: TenantTx,
    params: {
      tenantId: string;
      customerId: string | null;
      userId: string;
      lines: Array<{
        rawBuyerText: string | null;
        finalCatalogItemId: string | null;
        matchStage: string | null;
        draftCatalogItemId: string | null;
        partNumberRaw?: string | null;
      }>;
    },
  ): Promise<void> {
    const pack = loadDefaultPack('fasteners');

    for (const line of params.lines) {
      if (!line.finalCatalogItemId || !line.rawBuyerText) continue;
      const rawNorm = normAliasText(line.rawBuyerText, pack.spec.noise_words);
      if (!rawNorm) continue;

      const wasCorrected =
        line.draftCatalogItemId !== null && line.draftCatalogItemId !== line.finalCatalogItemId;

      if (params.customerId) {
        if (wasCorrected) {
          const existing = await tx.skuAlias.findFirst({
            where: { customer_id: params.customerId, raw_text_norm: rawNorm },
          });
          if (existing && existing.catalog_item_id !== line.finalCatalogItemId) {
            await tx.skuAlias.update({
              where: { id: existing.id },
              data: { status: 'retired' },
            });
          }
          await tx.$executeRaw`
            INSERT INTO public.sku_aliases
              (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, verified_by, status, last_used_at)
            VALUES
              (${params.tenantId}::uuid, ${params.customerId}::uuid, ${rawNorm}, ${line.finalCatalogItemId}::uuid, 'REP_CORRECTION', 0.970, 1, ${params.userId}::uuid, 'active', now())
            ON CONFLICT (tenant_id, customer_id, raw_text_norm)
            DO UPDATE SET
              catalog_item_id = EXCLUDED.catalog_item_id,
              source = 'REP_CORRECTION',
              confidence = 0.970,
              confirmations = public.sku_aliases.confirmations + 1,
              verified_by = EXCLUDED.verified_by,
              status = 'active',
              last_used_at = now(),
              updated_at = now()
          `;
        } else if (line.matchStage === 'RETRIEVAL' || line.matchStage === 'ALIAS_CUSTOMER' || line.matchStage === 'ALIAS_TENANT') {
          await tx.$executeRaw`
            INSERT INTO public.sku_aliases
              (tenant_id, customer_id, raw_text_norm, catalog_item_id, source, confidence, confirmations, usage_count, verified_by, status, last_used_at)
            VALUES
              (${params.tenantId}::uuid, ${params.customerId}::uuid, ${rawNorm}, ${line.finalCatalogItemId}::uuid, 'REP_ACCEPT', 0.950, 1, 1, ${params.userId}::uuid, 'active', now())
            ON CONFLICT (tenant_id, customer_id, raw_text_norm)
            DO UPDATE SET
              confirmations = public.sku_aliases.confirmations + 1,
              usage_count = public.sku_aliases.usage_count + 1,
              last_used_at = now(),
              updated_at = now()
          `;
        }

        // Record customer part number for future Stage 1 exact lookup
        if (line.partNumberRaw) {
          const pnNorm = normId(line.partNumberRaw);
          if (pnNorm) {
            await tx.$executeRaw`
              INSERT INTO public.customer_part_numbers
                (tenant_id, customer_id, part_number_norm, part_number_raw, catalog_item_id)
              VALUES
                (${params.tenantId}::uuid, ${params.customerId}::uuid, ${pnNorm}, ${line.partNumberRaw}, ${line.finalCatalogItemId}::uuid)
              ON CONFLICT (tenant_id, customer_id, part_number_norm) DO NOTHING
            `;
          }
        }
      }

      // Tenant-wide promotion check (§14.6): if >= 2 distinct customers map same rawNorm -> same item
      const distinctCusts = await tx.skuAlias.findMany({
        where: {
          raw_text_norm: rawNorm,
          catalog_item_id: line.finalCatalogItemId,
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
            (${params.tenantId}::uuid, NULL, ${rawNorm}, ${line.finalCatalogItemId}::uuid, 'REP_ACCEPT', 0.930, ${distinctCusts.length}, ${params.userId}::uuid, 'active', now())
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
    const pack = loadDefaultPack('fasteners');
    let created = 0;
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      for (const e of params.entries) {
        const item = await tx.catalogItem.findFirst({
          where: { sku_norm: normId(e.sku), is_active: true },
        });
        if (!item) continue;
        const rawNorm = normAliasText(e.buyerDescription, pack.spec.noise_words);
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

