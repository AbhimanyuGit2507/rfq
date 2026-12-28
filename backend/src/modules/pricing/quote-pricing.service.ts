import { Injectable } from '@nestjs/common';
import {
  DEFAULT_CONFIDENCE_GREEN,
  DEFAULT_COST_STALE_DAYS,
  DEFAULT_MARGIN_FLOOR,
  DEFAULT_QTY_ANOMALY_MULTIPLIER,
  Evidence,
  FreightConfig,
  inCurrency,
  ItemPricingData,
  LiveCommercialSnapshot,
  MatchDecision,
  PricedLine,
  PricedQuote,
  RuleException,
  RuleTypeSchema,
  unitCode,
  UomConversion,
} from '@cd/contracts';
import {
  computeLine,
  computeTotals,
  convertUnits,
  dec,
  getUomFactor,
  requestedUnit,
  CustomerPricingContext,
  evaluateRules,
  LineRuleContext,
  PriceRuleInput,
  resolvePrice,
  ThresholdConfig,
} from '@cd/pricing';
import { DEFAULT_PACK, loadDefaultPack } from '@cd/vertical-packs';
import { asItemName } from '../quotations/line-words.js';
import { TenantTx } from '../tenancy/tenancy.service.js';

export interface RecomputeLineInput {
  lineId?: string;
  lineNo: number;
  rfqLineId?: string | null;
  rawBuyerText: string | null;
  /** What a line that is not in the catalog is called on the quote. Left out: what the buyer wrote. */
  description?: string | null;
  catalogItemId: string | null;
  requestedQty: string | null;
  requestedUom: string | null;
  /** A price a rep typed or a vendor quoted. It is kept as is; everything else is resolved from its source. */
  fixedPrice?:
    | { source: 'MANUAL'; unitPrice: string }
    | { source: 'VENDOR_QUOTE'; unitPrice: string; unitCost: string | null; costSource: string | null; ref: string | null }
    | null;
  /** The unit the fixed price is for. It is turned into the line's unit when that is another one. */
  fixedPriceUom?: string | null;
  matchStage: string | null;
  matchConfidence: number | null;
  matchDecision: MatchDecision | null;
  matchReason: string | null;
  matchEvidence: Evidence[] | null;
  sourceVia: 'table' | 'free_text' | 'scan' | null;
  alternatives?: unknown;
  isFreight?: boolean;
  note?: string | null;
}

const unitWord = (uom: string) => (unitCode(uom) ?? uom).trim().toUpperCase();

/** A fixed price said for the unit the line is sold in now, or null when the item has no way from one to the other. */
function inUnit(
  fixed: RecomputeLineInput['fixedPrice'],
  item: ItemPricingData,
  from: string | null | undefined,
  to: string,
  synonyms: Record<string, string>,
): NonNullable<RecomputeLineInput['fixedPrice']> | null {
  if (!fixed || !from || from.toUpperCase() === to.toUpperCase()) return fixed ?? null;
  const pricedFor = requestedUnit(item, from, synonyms);
  if (pricedFor === to.toUpperCase()) return fixed;
  const [had, has] = [getUomFactor(item, pricedFor), getUomFactor(item, to)];
  if (!had || !has) return null;
  const per = (v: string) => dec(v).mul(has).div(had).toFixed(6);
  return fixed.source === 'MANUAL'
    ? { ...fixed, unitPrice: per(fixed.unitPrice) }
    : { ...fixed, unitPrice: per(fixed.unitPrice), unitCost: fixed.unitCost && per(fixed.unitCost) };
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
      // The Settings page used to save this one as margin_floor, which nothing read.
      marginFloor: map.get('margin.floor') ?? map.get('margin_floor') ?? DEFAULT_MARGIN_FLOOR,
      categoryMarginFloors: catFloors,
      qtyAnomalyMultiplier: map.get('qty.anomaly.multiplier') ?? DEFAULT_QTY_ANOMALY_MULTIPLIER,
      costStaleDays: Number(map.get('cost.stale.days') ?? DEFAULT_COST_STALE_DAYS),
      volatileCategories: (map.get('cost.volatile.categories') ?? 'copper,brass')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      requireShipTo: settings?.require_ship_to ?? false,
      requireDueDate: settings?.require_due_date ?? false,
      // Zero is how the Settings page says there is no limit.
      approveUnknownCost: map.get('approval.no_cost') === 'true',
      approvalTotal: Number(map.get('approval.total') ?? 0) > 0 ? map.get('approval.total')! : null,
    };
  }

  async priceAndEvaluate(
    tx: TenantTx,
    params: {
      tenantId: string;
      customerId: string | null;
      header: { shipTo: string | null; requestedDate: string | null; fileProblems?: string[]; requirements?: string[] };
      freight: FreightConfig | null;
      live: LiveCommercialSnapshot | null;
      lines: RecomputeLineInput[];
    },
  ): Promise<{
    pricedQuote: PricedQuote;
    exceptions: RuleException[];
    /** Every catalog line was priced from the ERP, not from the local copy. */
    allPricesLive: boolean;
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
    const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
    const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);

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
        // Price levels read from the ERP can hold a price for every item in the catalog.
        AND: [
          { OR: [{ customer_id: null }, ...(params.customerId ? [{ customer_id: params.customerId }] : [])] },
          { OR: [{ catalog_item_id: null }, { catalog_item_id: { in: itemIds } }] },
        ],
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
      source: r.source as PriceRuleInput['source'],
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
      const match = {
        matchConfidence: l.matchConfidence,
        conflicts: (l.matchEvidence ?? []).filter((e) => e.state === 'conflict'),
        suggestionCount: Array.isArray(l.alternatives) && l.matchDecision === 'needs_choice' ? l.alternatives.length : 0,
        matchReason: l.matchReason,
        sourceVia: l.sourceVia,
      };
      const cat = l.catalogItemId ? itemById.get(l.catalogItemId) : undefined;
      if (!cat) {
        // A price per piece says nothing about a box of something the catalog does not know.
        const sameUnit = !l.fixedPriceUom || unitWord(l.fixedPriceUom) === unitWord(l.requestedUom ?? 'EA');
        const fixed = sameUnit ? (l.fixedPrice ?? null) : null;
        const vendor = fixed?.source === 'VENDOR_QUOTE' ? fixed : null;
        const qtyStr = l.requestedQty ?? '0';
        const uomStr = l.requestedUom ?? 'EA';
        const unitPriceStr = fixed?.unitPrice ?? '0.000000';
        const calc = computeLine(qtyStr, unitPriceStr, vendor?.unitCost ?? null);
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
          priceSource: vendor ? 'VENDOR_QUOTE' : 'MANUAL',
          priceSourceRef: vendor?.ref ?? null,
          priceExplanation: vendor ? 'Vendor quote' : fixed ? 'Price entered by rep' : 'No item chosen yet',
          unitCost: vendor?.unitCost ?? null,
          costSource: vendor?.costSource ?? null,
          extendedPrice: calc.extendedPrice,
          margin: calc.margin,
          isFreight: Boolean(l.isFreight),
        };
        pricedLineDetails.push({
          input: l,
          priced,
          skuSnapshot: null,
          mpnSnapshot: null,
          descriptionSnapshot: l.description ?? asItemName(l.rawBuyerText, l.requestedQty, l.requestedUom),
          stockAvailable: null,
        });
        lineContexts.push({
          line: priced,
          item: null,
          ...match,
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

      const fixed = inUnit(l.fixedPrice ?? null, itemPricing, l.fixedPriceUom, conv.sellUom, pack.spec.uom_synonyms);
      const vendor = fixed?.source === 'VENDOR_QUOTE' ? fixed : null;
      const unitPrice = fixed?.unitPrice ?? resolved.unitPrice;
      const priceSource = fixed?.source ?? resolved.priceSource;
      const unitCost = vendor ? vendor.unitCost : resolved.unitCost;
      const priceExceptions = fixed
        ? resolved.exceptions.filter((e) => e.code !== 'NO_PRICE' && !(vendor?.unitCost && e.code === 'NO_COST'))
        : resolved.exceptions;

      const calc = computeLine(conv.sellQty, unitPrice, unitCost);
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
        priceSourceRef: vendor ? vendor.ref : fixed ? 'manual' : resolved.priceSourceRef,
        priceExplanation: vendor ? 'Vendor quote' : fixed ? 'Price entered by rep' : inCurrency(resolved.explanation, settings?.currency),
        unitCost,
        costSource: vendor ? vendor.costSource : resolved.costSource,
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
          ...match,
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
    }).map((e) => (e.code === 'CRITICAL_CREDIT_HOLD' ? { ...e, message: inCurrency(e.message, settings?.currency) } : e));

    const allPricesLive =
      Boolean(params.live?.live) &&
      lineContexts.every((c) => !c.item || Boolean(c.item.erpItemId && params.live?.items[c.item.erpItemId]));
    return { pricedQuote, exceptions, allPricesLive, pricedLineDetails };
  }
}

