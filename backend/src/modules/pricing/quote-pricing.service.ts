import { Injectable } from '@nestjs/common';
import {
  DEFAULT_CONFIDENCE_GREEN,
  DEFAULT_COST_STALE_DAYS,
  DEFAULT_MARGIN_FLOOR,
  DEFAULT_QTY_ANOMALY_MULTIPLIER,
  FreightConfig,
  ItemPricingData,
  LiveCommercialSnapshot,
  PricedLine,
  PricedQuote,
  RuleException,
  RuleTypeSchema,
  UomConversion,
} from '@cd/contracts';
import {
  computeLine,
  computeTotals,
  convertUnits,
  CustomerPricingContext,
  evaluateRules,
  LineRuleContext,
  PriceRuleInput,
  resolvePrice,
  ThresholdConfig,
} from '@cd/pricing';
import { loadDefaultPack } from '@cd/vertical-packs';
import { TenantTx } from '../tenancy/tenancy.service.js';

export interface RecomputeLineInput {
  lineId?: string;
  lineNo: number;
  rfqLineId?: string | null;
  rawBuyerText: string | null;
  catalogItemId: string | null;
  requestedQty: string | null;
  requestedUom: string | null;
  manualUnitPrice?: string | null;
  priceSourceOverride?: 'MANUAL' | null;
  matchStage: string | null;
  matchConfidence: number | null;
  hasAttributeConflict: boolean;
  sourceVia: 'table' | 'free_text' | 'scan' | null;
  alternatives?: unknown;
  isFreight?: boolean;
  note?: string | null;
}

@Injectable()
export class QuotePricingService {
  async loadThresholds(tx: TenantTx): Promise<ThresholdConfig> {
    const rows = await tx.threshold.findMany();
    const settings = await tx.tenantSettings.findFirst();
    const map = new Map<string, string>();
    const catFloors: Record<string, string> = {};
    for (const r of rows) {
      if (r.scope === 'tenant') map.set(r.key, r.value);
      else if (r.scope === 'category' && r.key === 'margin.floor' && r.scope_ref) {
        catFloors[r.scope_ref] = r.value;
      }
    }
    return {
      confidenceGreen: Number(map.get('confidence.green') ?? DEFAULT_CONFIDENCE_GREEN),
      marginFloor: map.get('margin.floor') ?? DEFAULT_MARGIN_FLOOR,
      categoryMarginFloors: catFloors,
      qtyAnomalyMultiplier: map.get('qty.anomaly.multiplier') ?? DEFAULT_QTY_ANOMALY_MULTIPLIER,
      costStaleDays: Number(map.get('cost.stale.days') ?? DEFAULT_COST_STALE_DAYS),
      volatileCategories: (map.get('cost.volatile.categories') ?? 'copper,brass')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      requireShipTo: settings?.require_ship_to ?? false,
      requireDueDate: settings?.require_due_date ?? false,
    };
  }

  async priceAndEvaluate(
    tx: TenantTx,
    params: {
      tenantId: string;
      customerId: string | null;
      header: { shipTo: string | null; requestedDate: string | null };
      freight: FreightConfig | null;
      live: LiveCommercialSnapshot | null;
      lines: RecomputeLineInput[];
    },
  ): Promise<{
    pricedQuote: PricedQuote;
    exceptions: RuleException[];
    pricedLineDetails: Array<{
      input: RecomputeLineInput;
      priced: PricedLine;
      skuSnapshot: string | null;
      mpnSnapshot: string | null;
      descriptionSnapshot: string | null;
      stockAvailable: string | null;
    }>;
  }> {
    const todayIso = new Date().toISOString().slice(0, 10);
    const thresholds = await this.loadThresholds(tx);
    const pack = loadDefaultPack('fasteners');

    const itemIds = params.lines
      .map((l) => l.catalogItemId)
      .filter((id): id is string => Boolean(id));

    const catalogRows = itemIds.length
      ? await tx.catalogItem.findMany({ where: { id: { in: itemIds } } })
      : [];
    const itemById = new Map(catalogRows.map((c) => [c.id, c]));

    const customerRow = params.customerId
      ? await tx.customer.findUnique({ where: { id: params.customerId } })
      : null;

    const customerCtx: CustomerPricingContext | null = customerRow
      ? { id: customerRow.id, priceLevel: customerRow.price_level }
      : null;

    const ruleRows = await tx.customerPriceRule.findMany({
      where: {
        OR: [{ customer_id: null }, ...(params.customerId ? [{ customer_id: params.customerId }] : [])],
      },
    });
    const rules: PriceRuleInput[] = ruleRows.map((r) => ({
      id: r.id,
      customerId: r.customer_id,
      catalogItemId: r.catalog_item_id,
      categoryCode: r.category_code,
      ruleType: RuleTypeSchema.parse(r.rule_type),
      rulePayload: (r.rule_payload ?? {}) as Record<string, unknown>,
      priority: r.priority,
      effectiveFrom: r.effective_from ? r.effective_from.toISOString().slice(0, 10) : null,
      effectiveTo: r.effective_to ? r.effective_to.toISOString().slice(0, 10) : null,
      source: r.source as 'ADMIN' | 'ERP_IMPORT',
      createdAt: r.created_at.toISOString(),
    }));

    const historyRows =
      params.customerId && itemIds.length > 0
        ? await tx.customerItemHistory.findMany({
            where: { customer_id: params.customerId, catalog_item_id: { in: itemIds } },
          })
        : [];
    const historyByItem = new Map(historyRows.map((h) => [h.catalog_item_id, h]));

    const pricedLineDetails: Array<{
      input: RecomputeLineInput;
      priced: PricedLine;
      skuSnapshot: string | null;
      mpnSnapshot: string | null;
      descriptionSnapshot: string | null;
      stockAvailable: string | null;
    }> = [];
    const lineContexts: LineRuleContext[] = [];

    for (const l of params.lines) {
      const cat = l.catalogItemId ? itemById.get(l.catalogItemId) : undefined;
      if (!cat) {
        const qtyStr = l.requestedQty ?? '0';
        const uomStr = l.requestedUom ?? 'EA';
        const unitPriceStr = l.manualUnitPrice ?? '0.000000';
        const calc = computeLine(qtyStr, unitPriceStr, null);
        const priced: PricedLine = {
          lineId: l.lineId,
          lineNo: l.lineNo,
          catalogItemId: null,
          requestedQty: l.requestedQty,
          requestedUom: l.requestedUom,
          qty: qtyStr,
          uom: uomStr,
          conversionFactor: '1.000000',
          baseQty: `${qtyStr}`,
          unitPrice: unitPriceStr,
          priceSource: 'MANUAL',
          priceSourceRef: null,
          priceExplanation: 'Unmatched line',
          unitCost: null,
          costSource: null,
          extendedPrice: calc.extendedPrice,
          margin: null,
          isFreight: Boolean(l.isFreight),
        };
        pricedLineDetails.push({
          input: l,
          priced,
          skuSnapshot: null,
          mpnSnapshot: null,
          descriptionSnapshot: l.rawBuyerText,
          stockAvailable: null,
        });
        lineContexts.push({
          line: priced,
          item: null,
          matchConfidence: l.matchConfidence,
          hasAttributeConflict: l.hasAttributeConflict,
          sourceVia: l.sourceVia,
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        });
        continue;
      }

      const itemPricing: ItemPricingData = {
        catalogItemId: cat.id,
        erpItemId: cat.erp_item_id,
        sku: cat.sku,
        description: cat.description,
        baseUom: cat.base_uom,
        conversions: (Array.isArray(cat.uom_conversions) ? cat.uom_conversions : []) as UomConversion[],
        listPrice: cat.list_price ? cat.list_price.toString() : null,
        standardCost: cat.standard_cost ? cat.standard_cost.toString() : null,
        costUpdatedAt: cat.cost_updated_at ? cat.cost_updated_at.toISOString() : null,
        categoryCode: cat.category_code,
        isActive: cat.is_active,
      };

      const qtyForConv = l.requestedQty ?? '1';
      const conv = convertUnits(itemPricing, qtyForConv, l.requestedUom, pack.spec.uom_synonyms, {
        lineId: l.lineId,
        lineNo: l.lineNo,
      });

      const resolved = resolvePrice(
        itemPricing,
        customerCtx,
        conv.sellQty,
        conv.sellUom,
        params.live,
        rules,
        todayIso,
        { lineId: l.lineId, lineNo: l.lineNo },
      );

      const unitPrice =
        l.priceSourceOverride === 'MANUAL' && l.manualUnitPrice
          ? l.manualUnitPrice
          : resolved.unitPrice;
      const priceSource =
        l.priceSourceOverride === 'MANUAL' && l.manualUnitPrice ? 'MANUAL' : resolved.priceSource;
      const priceExceptions =
        l.priceSourceOverride === 'MANUAL' && l.manualUnitPrice
          ? resolved.exceptions.filter((e) => e.code !== 'NO_PRICE')
          : resolved.exceptions;

      const calc = computeLine(conv.sellQty, unitPrice, resolved.unitCost);
      const priced: PricedLine = {
        lineId: l.lineId,
        lineNo: l.lineNo,
        catalogItemId: cat.id,
        requestedQty: l.requestedQty,
        requestedUom: l.requestedUom,
        qty: conv.sellQty,
        uom: conv.sellUom,
        conversionFactor: conv.conversionFactor,
        baseQty: conv.baseQty,
        unitPrice,
        priceSource,
        priceSourceRef: priceSource === 'MANUAL' ? 'manual' : resolved.priceSourceRef,
        priceExplanation:
          priceSource === 'MANUAL' ? 'Manual override by rep' : resolved.explanation,
        unitCost: resolved.unitCost,
        costSource: resolved.costSource,
        extendedPrice: calc.extendedPrice,
        margin: calc.margin,
        isFreight: Boolean(l.isFreight),
      };

      const hist = historyByItem.get(cat.id);
      const liveItem = params.live?.items[cat.erp_item_id];
      const stockAvail = liveItem?.qtyAvailable ?? cat.qty_available_cache?.toString() ?? null;

      pricedLineDetails.push({
        input: l,
        priced,
        skuSnapshot: cat.sku,
        mpnSnapshot: cat.mpn,
        descriptionSnapshot: cat.name,
        stockAvailable: stockAvail,
      });

      lineContexts.push({
        line: priced,
        item: itemPricing,
        matchConfidence: l.matchConfidence,
        hasAttributeConflict: l.hasAttributeConflict,
        sourceVia: l.sourceVia,
        customerAvgQty: hist ? hist.avg_qty.toString() : null,
        customerOrderCount: hist ? hist.order_count : 0,
        unitExceptions: conv.exceptions,
        priceExceptions,
      });
    }

    const pricedQuote = computeTotals(
      pricedLineDetails.map((d) => d.priced),
      params.freight,
    );

    const exceptions = evaluateRules({
      quote: pricedQuote,
      lineContexts,
      customer: customerRow
        ? {
            id: customerRow.id,
            creditLimit: customerRow.credit_limit_cache?.toString() ?? null,
            openBalance: customerRow.open_balance_cache?.toString() ?? null,
            creditHold: customerRow.credit_hold_cache,
          }
        : null,
      header: params.header,
      live: params.live,
      thresholds,
      todayIso,
    });

    return { pricedQuote, exceptions, pricedLineDetails };
  }
}

