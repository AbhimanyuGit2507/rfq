import {
  CostPlusPctPayloadSchema,
  FixedPricePayloadSchema,
  ItemPricingData,
  LiveCommercialSnapshot,
  PctOffListPayloadSchema,
  PriceLevelPayloadSchema,
  PriceSource,
  QtyBreakPayloadSchema,
  RuleException,
  RuleType,
} from '@cd/contracts';
import { dec, Decimal, roundHalfUp } from './decimal.js';
import { getUomFactor } from './units.js';

export interface PriceRuleInput {
  id: string;
  customerId: string | null;
  catalogItemId: string | null;
  categoryCode: string | null;
  ruleType: RuleType;
  rulePayload: Record<string, unknown>;
  priority: number;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  source: 'ADMIN' | 'ERP_IMPORT' | 'FILE_IMPORT';
  createdAt?: string;
}

export interface CustomerPricingContext {
  id: string;
  priceLevel: string | null;
}

export interface PriceResolution {
  unitPrice: string;
  priceSource: PriceSource;
  priceSourceRef: string | null;
  explanation: string;
  unitCost: string | null;
  costSource: string | null;
  exceptions: RuleException[];
}

function isEffectiveOn(rule: PriceRuleInput, todayIso: string): boolean {
  if (rule.effectiveFrom && todayIso < rule.effectiveFrom) return false;
  if (rule.effectiveTo && todayIso > rule.effectiveTo) return false;
  return true;
}

/** The rule that says most about who and what comes first: a price for one item goes before a discount on everything. */
function ruleSpecificityRank(rule: PriceRuleInput): number {
  if (rule.customerId && rule.catalogItemId) return 1;
  if (rule.customerId && rule.categoryCode) return 2;
  if (rule.customerId) return 3;
  if (rule.catalogItemId) return 4;
  if (rule.categoryCode) return 5;
  return 6;
}

function sortRules(rules: PriceRuleInput[]): PriceRuleInput[] {
  return [...rules].sort((a, b) => {
    const specDiff = ruleSpecificityRank(a) - ruleSpecificityRank(b);
    if (specDiff !== 0) return specDiff;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
  });
}

function resolveCostInSellUom(
  item: ItemPricingData,
  sellFactor: InstanceType<typeof Decimal>,
  live: LiveCommercialSnapshot | null,
): { unitCost: InstanceType<typeof Decimal> | null; costSource: string | null } {
  const liveItem = item.erpItemId && live ? live.items[item.erpItemId] : undefined;
  // An ERP holds 0.00 for an item nobody entered a cost for. Taken as a cost it would read as 100% margin.
  if (liveItem?.unitCost !== undefined && dec(liveItem.unitCost).gt(0)) {
    const priceUomFactor = liveItem.priceUom ? getUomFactor(item, liveItem.priceUom) : dec(1);
    if (priceUomFactor) {
      return {
        unitCost: dec(liveItem.unitCost).mul(sellFactor).div(priceUomFactor),
        costSource: 'ERP_LIVE',
      };
    }
  }
  if (item.standardCost !== null && dec(item.standardCost).gt(0)) {
    return {
      unitCost: dec(item.standardCost).mul(sellFactor),
      costSource: 'STANDARD_COST',
    };
  }
  return { unitCost: null, costSource: null };
}

function evaluateRule(
  rule: PriceRuleInput,
  item: ItemPricingData,
  customer: CustomerPricingContext | null,
  sellFactor: InstanceType<typeof Decimal>,
  baseQty: InstanceType<typeof Decimal>,
  sellUom: string,
  listPriceSell: InstanceType<typeof Decimal> | null,
  stdCostSell: InstanceType<typeof Decimal> | null,
  liveCostSell: InstanceType<typeof Decimal> | null,
): { unitPrice: InstanceType<typeof Decimal>; explanation: string } | null {
  switch (rule.ruleType) {
    case 'FIXED_PRICE': {
      const payload = FixedPricePayloadSchema.parse(rule.rulePayload);
      const uomFactor = getUomFactor(item, payload.uom);
      if (!uomFactor) return null;
      const unitPrice = dec(payload.unit_price).mul(sellFactor).div(uomFactor);
      return {
        unitPrice,
        explanation: `Fixed price rule ${rule.id}: $${roundHalfUp(dec(payload.unit_price), 2)}/${payload.uom.toUpperCase()}`,
      };
    }
    case 'PCT_OFF_LIST': {
      const payload = PctOffListPayloadSchema.parse(rule.rulePayload);
      if (!listPriceSell) return null;
      const factor = dec(1).minus(dec(payload.pct).div(100));
      const unitPrice = listPriceSell.mul(factor);
      return {
        unitPrice,
        explanation: `Rule ${rule.id}: ${payload.pct}% off list $${roundHalfUp(listPriceSell, 2)}/${sellUom}`,
      };
    }
    case 'COST_PLUS_PCT': {
      const payload = CostPlusPctPayloadSchema.parse(rule.rulePayload);
      const cost = payload.cost_basis === 'live' ? (liveCostSell ?? stdCostSell) : stdCostSell;
      if (!cost) return null;
      const unitPrice = cost.mul(dec(1).plus(dec(payload.pct).div(100)));
      return {
        unitPrice,
        explanation: `Rule ${rule.id}: cost $${roundHalfUp(cost, 2)} + ${payload.pct}%`,
      };
    }
    case 'QTY_BREAK': {
      const payload = QtyBreakPayloadSchema.parse(rule.rulePayload);
      const breakFactor = getUomFactor(item, payload.uom);
      if (!breakFactor) return null;
      const qtyInBreakUom = baseQty.div(breakFactor);
      const matching = [...payload.breaks]
        .filter((b) => dec(b.min_qty).lte(qtyInBreakUom))
        .sort((a, b) => dec(b.min_qty).cmp(dec(a.min_qty)));
      const tier = matching[0];
      if (!tier) return null;
      const unitPrice = dec(tier.unit_price).mul(sellFactor).div(breakFactor);
      return {
        unitPrice,
        explanation: `Qty break (${tier.min_qty}+ ${payload.uom.toUpperCase()}): $${roundHalfUp(dec(tier.unit_price), 2)}/${payload.uom.toUpperCase()}`,
      };
    }
    case 'PRICE_LEVEL': {
      const payload = PriceLevelPayloadSchema.parse(rule.rulePayload);
      if (!customer?.priceLevel || customer.priceLevel !== payload.level) return null;
      if ('unit_price' in payload) {
        const unitPrice = dec(payload.unit_price).mul(sellFactor);
        return { unitPrice, explanation: `Price level ${payload.level}: $${roundHalfUp(unitPrice, 2)}/${sellUom}` };
      }
      if (!listPriceSell) return null;
      const unitPrice = listPriceSell.mul(dec(1).plus(dec(payload.pct).div(100)));
      return {
        unitPrice,
        explanation: `Price level ${payload.level} (${payload.pct}%): $${roundHalfUp(unitPrice, 2)}/${sellUom}`,
      };
    }
  }
}

export function resolvePrice(
  item: ItemPricingData,
  customer: CustomerPricingContext | null,
  sellQtyStr: string,
  sellUom: string,
  live: LiveCommercialSnapshot | null,
  rules: PriceRuleInput[],
  todayIso: string,
  lineMeta: { lineId?: string; lineNo?: number } = {},
): PriceResolution {
  const exceptions: RuleException[] = [];
  const sellFactor = getUomFactor(item, sellUom) ?? dec(1);
  const sellQty = dec(sellQtyStr);
  const baseQty = sellQty.mul(sellFactor);

  const liveItem = item.erpItemId && live?.live ? live.items[item.erpItemId] : undefined;
  const priceUomFactor = liveItem?.priceUom ? getUomFactor(item, liveItem.priceUom) : dec(1);
  const reached = (liveItem?.priceBreaks ?? [])
    .filter((b) => priceUomFactor && baseQty.div(priceUomFactor).gte(b.minQty))
    .sort((a, b) => dec(b.minQty).cmp(a.minQty))[0];
  const livePriced = reached ?? liveItem;
  // An ERP holds 0.00 for an item it has no price for. A price for a unit we do not know cannot be used.
  const livePrice =
    priceUomFactor && livePriced?.unitPrice !== undefined && dec(livePriced.unitPrice).gt(0)
      ? dec(livePriced.unitPrice).mul(sellFactor).div(priceUomFactor)
      : null;
  const standardLive = livePriced?.priceKind === 'standard' ? livePrice : null;
  const savedList = item.listPrice !== null && dec(item.listPrice).gt(0) ? dec(item.listPrice).mul(sellFactor) : null;
  const listPriceSell = standardLive ?? savedList;
  const stdCostSell = item.standardCost !== null && dec(item.standardCost).gt(0) ? dec(item.standardCost).mul(sellFactor) : null;
  const resolvedCost = resolveCostInSellUom(item, sellFactor, live);

  if (resolvedCost.unitCost === null) {
    exceptions.push({
      code: 'NO_COST',
      severity: 'warning',
      lineId: lineMeta.lineId,
      lineNo: lineMeta.lineNo,
      message: `No cost on file for ${item.sku ?? 'this item'}, so the margin is not known`,
    });
  }

  const unitCostStr = resolvedCost.unitCost ? resolvedCost.unitCost.toFixed(6) : null;

  // 1. Live ERP contract price (§15.3)
  if (livePrice && !standardLive) {
    return {
      unitPrice: livePrice.toFixed(6),
      priceSource: 'ERP_CONTRACT',
      priceSourceRef: `erp:${item.erpItemId}`,
      explanation: `Live ERP contract price: $${roundHalfUp(livePrice, 2)}/${sellUom.toUpperCase()}`,
      unitCost: unitCostStr,
      costSource: resolvedCost.costSource,
      exceptions,
    };
  }

  const activeRules = rules.filter((r) => isEffectiveOn(r, todayIso));

  const tryBucket = (
    bucketRules: PriceRuleInput[],
    sourceLabel: PriceSource,
  ): PriceResolution | null => {
    for (const rule of sortRules(bucketRules)) {
      const evaluated = evaluateRule(
        rule,
        item,
        customer,
        sellFactor,
        baseQty,
        sellUom.toUpperCase(),
        listPriceSell,
        stdCostSell,
        resolvedCost.unitCost,
      );
      if (evaluated) {
        return {
          unitPrice: evaluated.unitPrice.toFixed(6),
          priceSource: sourceLabel,
          priceSourceRef: `rule:${rule.id}`,
          explanation: evaluated.explanation,
          unitCost: unitCostStr,
          costSource: resolvedCost.costSource,
          exceptions,
        };
      }
    }
    return null;
  };

  if (customer) {
    // 2. Local rule, item + customer
    const hit2 = tryBucket(
      activeRules.filter(
        (r) => r.customerId === customer.id && r.catalogItemId === item.catalogItemId,
      ),
      'LOCAL_RULE',
    );
    if (hit2) return hit2;

    // 3. Local rule, category + customer
    if (item.categoryCode) {
      const hit3 = tryBucket(
        activeRules.filter(
          (r) =>
            r.customerId === customer.id &&
            !r.catalogItemId &&
            r.categoryCode === item.categoryCode,
        ),
        'LOCAL_RULE',
      );
      if (hit3) return hit3;
    }

    // 4. Local rule, customer-wide
    const hit4 = tryBucket(
      activeRules.filter(
        (r) => r.customerId === customer.id && !r.catalogItemId && !r.categoryCode,
      ),
      'LOCAL_RULE',
    );
    if (hit4) return hit4;

    // 4b. The customer's price level: one set here, or as last read from the ERP, used while the ERP cannot answer
    const hitLevel = tryBucket(
      activeRules.filter(
        (r) =>
          r.customerId === null &&
          (r.source !== 'ERP_IMPORT' || !standardLive) &&
          r.ruleType === 'PRICE_LEVEL' &&
          (r.catalogItemId === item.catalogItemId || (!r.catalogItemId && (!r.categoryCode || r.categoryCode === item.categoryCode))),
      ),
      'LOCAL_RULE',
    );
    if (hitLevel) return hitLevel;
  }

  // 5. Local rule, tenant default (rules made here or read from a file, with customer_id NULL)
  const hit5 = tryBucket(
    activeRules.filter(
      (r) =>
        r.customerId === null &&
        r.source !== 'ERP_IMPORT' &&
        (r.catalogItemId === item.catalogItemId ||
          (r.categoryCode !== null && r.categoryCode === item.categoryCode) ||
          (!r.catalogItemId && !r.categoryCode)),
    ),
    'LOCAL_RULE',
  );
  if (hit5) return hit5;

  // 6. Catalog volume tier (QTY_BREAK imported as catalog tiers)
  const hit6 = tryBucket(
    activeRules.filter(
      (r) =>
        r.customerId === null &&
        r.source === 'ERP_IMPORT' &&
        r.ruleType === 'QTY_BREAK' &&
        (r.catalogItemId === item.catalogItemId || !r.catalogItemId),
    ),
    'CATALOG_TIER',
  );
  if (hit6) return hit6;

  // 7. The price everyone pays: the ERP's own when it answered, the saved one when not
  if (standardLive) {
    return {
      unitPrice: standardLive.toFixed(6),
      priceSource: 'ERP_CONTRACT',
      priceSourceRef: `erp:${item.erpItemId}`,
      explanation: `Live ERP price: $${roundHalfUp(standardLive, 2)}/${sellUom.toUpperCase()}`,
      unitCost: unitCostStr,
      costSource: resolvedCost.costSource,
      exceptions,
    };
  }
  if (listPriceSell !== null) {
    return {
      unitPrice: listPriceSell.toFixed(6),
      priceSource: 'CATALOG_BASE',
      priceSourceRef: `catalog:${item.catalogItemId}`,
      explanation: `Catalog list price: $${roundHalfUp(listPriceSell, 2)}/${sellUom.toUpperCase()}`,
      unitCost: unitCostStr,
      costSource: resolvedCost.costSource,
      exceptions,
    };
  }

  // 8. No price found -> critical exception
  exceptions.push({
    code: 'NO_PRICE',
    severity: 'critical',
    lineId: lineMeta.lineId,
    lineNo: lineMeta.lineNo,
    message: `No price found for SKU ${item.sku ?? item.catalogItemId}; manual price required`,
  });

  return {
    unitPrice: '0.000000',
    priceSource: 'MANUAL',
    priceSourceRef: null,
    explanation: 'No price found; manual entry required',
    unitCost: unitCostStr,
    costSource: resolvedCost.costSource,
    exceptions,
  };
}

