import {
  ItemPricingData,
  LiveCommercialSnapshot,
  PricedLine,
  PricedQuote,
  RuleException,
} from '@cd/contracts';
import { dec } from './decimal.js';
import { getUomFactor } from './units.js';

export interface ThresholdConfig {
  confidenceGreen: number;
  marginFloor: string;
  categoryMarginFloors: Record<string, string>;
  qtyAnomalyMultiplier: string;
  costStaleDays: number;
  volatileCategories: string[];
  requireShipTo: boolean;
  requireDueDate: boolean;
  /** A line whose cost nobody knows needs a manager, because its margin cannot be checked. */
  approveUnknownCost?: boolean;
  /** Quotes above this total need a manager. Null when there is no such limit. */
  approvalTotal: string | null;
}

export interface LineRuleContext {
  line: PricedLine;
  item: ItemPricingData | null;
  matchConfidence: number | null;
  /** Attributes where the chosen item differs from what the buyer wrote. */
  conflicts: Array<{ attribute: string; requested: string | null; item: string | null }>;
  /** Items offered to the rep on a line that has none chosen. */
  suggestionCount: number;
  matchReason: string | null;
  sourceVia: 'table' | 'free_text' | 'scan' | null;
  customerAvgQty: string | null;
  customerOrderCount: number;
  unitExceptions: RuleException[];
  priceExceptions: RuleException[];
}

export interface EvaluateRulesInput {
  quote: PricedQuote;
  lineContexts: LineRuleContext[];
  customer: {
    id: string;
    creditLimit: string | null;
    openBalance: string | null;
    creditHold: boolean;
  } | null;
  header: {
    shipTo: string | null;
    requestedDate: string | null;
    /** Files, or parts of files, that could not be read. Items may be missing. */
    fileProblems?: string[];
    /** Rules about the goods found in the request, such as "pipe shall have end caps". They are not items. */
    requirements?: string[];
  };
  live: LiveCommercialSnapshot | null;
  thresholds: ThresholdConfig;
  todayIso: string;
}

function daysBetweenIso(earlierIso: string, laterIso: string): number {
  const t1 = Date.parse(earlierIso.slice(0, 10));
  const t2 = Date.parse(laterIso.slice(0, 10));
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 0;
  return Math.floor((t2 - t1) / 86_400_000);
}

const roundQty = (v: string) => dec(v).toDecimalPlaces(0).toFixed();

/** class_12_9 is written class 12.9. */
const say = (v: string | null | undefined) => (v ?? '').replace(/^class_(\d+)_(\d+)$/, 'class $1.$2').replaceAll('_', ' ');

export function evaluateRules(input: EvaluateRulesInput): RuleException[] {
  const out: RuleException[] = [];
  const { quote, lineContexts, customer, header, live, thresholds, todayIso } = input;

  if (!customer) {
    out.push({
      code: 'CUSTOMER_UNKNOWN',
      severity: 'critical',
      message: 'Customer could not be identified; select customer before submitting',
    });
  }

  if (thresholds.approvalTotal !== null && dec(quote.total).gt(dec(thresholds.approvalTotal))) {
    const limit = Number(thresholds.approvalTotal).toLocaleString('en-US', { minimumFractionDigits: 2 });
    out.push({ code: 'OVER_APPROVAL_TOTAL', severity: 'critical', message: `Quotes over ${limit} go to a manager` });
  }

  if (live?.live && live.priceNote) out.push({ code: 'PRICES_NOT_LIVE', severity: 'warning', message: live.priceNote });
  if (!live || !live.live) {
    out.push({
      code: 'PRICES_NOT_LIVE',
      severity: live?.unchecked ? 'warning' : 'info',
      message: live?.unchecked
        ? 'The ERP did not answer, so prices are from the saved catalog. This customer’s own prices may be missing. Refresh prices before you send this.'
        : 'Prices and stock are from the saved catalog. No ERP is connected to check them.',
    });
  }

  if ((thresholds.requireShipTo && !header.shipTo) || (thresholds.requireDueDate && !header.requestedDate)) {
    const missing: string[] = [];
    if (thresholds.requireShipTo && !header.shipTo) missing.push('the ship-to address');
    if (thresholds.requireDueDate && !header.requestedDate) missing.push('the date you need it by');
    out.push({
      code: 'MISSING_REQUIRED_FIELDS',
      severity: 'warning',
      message: `The request does not say ${missing.join(' or ').replace('you need', 'they need')}. Add it under Edit details, or ask the buyer.`,
      data: { missing },
    });
  }

  if (header.fileProblems?.length) {
    out.push({
      code: 'FILE_NOT_READ',
      severity: 'critical',
      message: `Items may be missing. ${header.fileProblems.join(' ')}`,
    });
  }

  if (header.requirements?.length) {
    const more = header.requirements.length - 3;
    out.push({
      code: 'BUYER_REQUIREMENTS',
      severity: 'warning',
      message: `The request sets rules for the goods: ${header.requirements.slice(0, 3).join(' | ')}${more > 0 ? ` | and ${more} more, see the request` : ''}`,
    });
  }

  // Credit exposure check (§15.6, §15.7)
  if (customer) {
    const liveCust = live?.customer;
    const hold = liveCust ? liveCust.creditHold : customer.creditHold;
    const limitStr = liveCust?.creditLimit ?? customer.creditLimit;
    const balStr = liveCust?.openBalance ?? customer.openBalance ?? '0';
    const openOrdersStr = liveCust?.openOrders ?? '0';

    if (hold) {
      out.push({
        code: 'CRITICAL_CREDIT_HOLD',
        severity: 'critical',
        message: 'Customer account is on credit hold',
        data: { creditHold: true },
      });
    } else if (limitStr !== null && limitStr !== undefined) {
      const exposure = dec(balStr).plus(dec(openOrdersStr)).plus(dec(quote.total));
      if (exposure.gt(dec(limitStr))) {
        out.push({
          code: 'CRITICAL_CREDIT_HOLD',
          severity: 'critical',
          message: `Quote exposure $${exposure.toFixed(2)} exceeds credit limit $${dec(limitStr).toFixed(2)}`,
          data: {
            exposure: exposure.toFixed(2),
            creditLimit: dec(limitStr).toFixed(2),
          },
        });
      }
    }
  }

  const seenItems = new Map<string, number>();

  for (const ctx of lineContexts) {
    const { line, item } = ctx;
    if (line.isFreight) continue;

    out.push(
      ...ctx.unitExceptions,
      ...ctx.priceExceptions.map((e) => (e.code === 'NO_COST' && thresholds.approveUnknownCost ? { ...e, severity: 'critical' as const } : e)),
    );

    if (ctx.sourceVia === 'scan') {
      out.push({
        code: 'SCAN_SOURCE',
        severity: 'info',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: 'Line extracted from scanned document or image; verify text and quantity',
      });
    }

    if (line.requestedQty === null || dec(line.qty).lte(0)) {
      out.push({
        code: 'MISSING_QTY',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: line.requestedQty === null ? 'Quantity is missing on this line' : 'The quantity is zero or less',
      });
    }

    if (WHOLE_UNITS.has(line.uom.toUpperCase()) && !dec(line.qty).isInteger()) {
      out.push({
        code: 'QTY_ANOMALY',
        severity: 'warning',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: `${dec(line.qty).toFixed()} ${line.uom} is not a whole number`,
      });
    }

    const chosen = line.catalogItemId !== null || line.priceSource === 'VENDOR_QUOTE';
    if (chosen && dec(line.unitPrice).lte(0) && !ctx.priceExceptions.some((e) => e.code === 'NO_PRICE')) {
      out.push({
        code: 'NO_PRICE',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: 'This line has no price',
      });
    }

    const checkMargin = (floorStr: string) => {
      if (line.margin === null || !dec(line.margin).lt(dec(floorStr))) return;
      out.push({
        code: 'MARGIN_FLOOR_BREACH',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: dec(line.margin).lt(0)
          ? 'The price is below cost'
          : `Margin is ${dec(line.margin).mul(100).toFixed(1)}%, under your lowest of ${dec(floorStr).mul(100).toFixed(1)}%`,
        data: { margin: line.margin, floor: floorStr },
      });
    };
    if (!item || !line.catalogItemId) {
      // Bought in for this quote: there is no catalog item to choose, but the margin rule still holds.
      if (line.priceSource === 'VENDOR_QUOTE') {
        checkMargin(thresholds.marginFloor);
        continue;
      }
      // Something special a rep put a price on. Nobody told us what it costs.
      if (dec(line.unitPrice).gt(0)) {
        out.push({
          code: 'NO_COST',
          severity: thresholds.approveUnknownCost ? 'critical' : 'warning',
          lineId: line.lineId,
          lineNo: line.lineNo,
          message: 'Not in your catalog and priced by hand, so the margin is not known',
        });
        continue;
      }
      out.push({
        code: 'UNMATCHED_LINE',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: ctx.matchReason ?? 'No matching catalog item found',
        data: { suggestions: ctx.suggestionCount },
      });
      continue;
    }

    const prevLine = seenItems.get(item.catalogItemId);
    if (prevLine !== undefined) {
      out.push({
        code: 'DUPLICATE_LINE',
        severity: 'warning',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: `Duplicate SKU also appears on line ${prevLine}`,
        data: { firstLineNo: prevLine, catalogItemId: item.catalogItemId },
      });
    } else {
      seenItems.set(item.catalogItemId, line.lineNo);
    }

    const liveItem = item.erpItemId && live ? live.items[item.erpItemId] : undefined;
    const isActive = liveItem ? liveItem.isActive : item.isActive;
    if (!isActive) {
      out.push({
        code: 'ITEM_INACTIVE',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: `SKU ${item.sku ?? item.catalogItemId} is inactive or superseded`,
      });
    }

    if (ctx.conflicts.length > 0) {
      const text = ctx.conflicts
        .map((c) => `${say(c.attribute)} ${say(c.requested)}, item is ${say(c.item)}`)
        .join('; ');
      out.push({
        code: 'LOW_SKU_CONFIDENCE',
        severity: 'critical',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: `Not what the buyer asked for: ${text}`,
        data: { conflicts: ctx.conflicts },
      });
    } else if (ctx.matchConfidence !== null && ctx.matchConfidence < thresholds.confidenceGreen) {
      out.push({
        code: 'LOW_SKU_CONFIDENCE',
        severity: 'warning',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: `Match confidence (${ctx.matchConfidence}) below threshold (${thresholds.confidenceGreen})`,
        data: { confidence: ctx.matchConfidence },
      });
    }

    if (live?.live && !liveItem) {
      out.push({
        code: 'PRICES_NOT_LIVE',
        severity: 'info',
        lineId: line.lineId,
        lineNo: line.lineNo,
        message: 'Priced from the saved catalog; the ERP returned no price for this item',
      });
    }

    checkMargin((item.categoryCode ? thresholds.categoryMarginFloors[item.categoryCode] : undefined) ?? thresholds.marginFloor);

    // Stale cost alert
    if (item.costUpdatedAt && item.categoryCode && thresholds.volatileCategories.includes(item.categoryCode)) {
      const ageDays = daysBetweenIso(item.costUpdatedAt, todayIso);
      if (ageDays > thresholds.costStaleDays) {
        out.push({
          code: 'STALE_COST_ALERT',
          severity: 'warning',
          lineId: line.lineId,
          lineNo: line.lineNo,
          message: `The cost has not changed for ${ageDays} days, and prices of ${item.categoryCode} move often`,
          data: { ageDays, thresholdDays: thresholds.costStaleDays },
        });
      }
    }

    // Quantity anomaly (min 3 prior orders, §15.6)
    if (ctx.customerAvgQty && ctx.customerOrderCount >= 3) {
      const factor = getUomFactor(item, line.uom) ?? dec(1);
      const baseQty = dec(line.qty).mul(factor);
      const thresholdQty = dec(ctx.customerAvgQty).mul(dec(thresholds.qtyAnomalyMultiplier));
      const farUnder = baseQty.gt(0) && baseQty.mul(dec(thresholds.qtyAnomalyMultiplier)).lt(ctx.customerAvgQty);
      if (baseQty.gt(thresholdQty) || farUnder) {
        out.push({
          code: 'QTY_ANOMALY',
          severity: 'warning',
          lineId: line.lineId,
          lineNo: line.lineNo,
          message: `They usually order about ${roundQty(ctx.customerAvgQty)}. This asks for ${baseQty.toFixed()}.`,
          data: { requestedBaseQty: baseQty.toFixed(), avgQty: ctx.customerAvgQty },
        });
      }
    }

    // Live stock check
    if (live?.live && liveItem?.qtyAvailable !== undefined) {
      const baseQty = dec(line.baseQty);
      if (dec(liveItem.qtyAvailable).lt(baseQty)) {
        out.push({
          code: 'INSUFFICIENT_STOCK',
          severity: 'warning',
          lineId: line.lineId,
          lineNo: line.lineNo,
          message: `${dec(liveItem.qtyAvailable).toFixed()} in stock, ${baseQty.toFixed()} asked for`,
          data: { available: liveItem.qtyAvailable, needed: baseQty.toFixed() },
        });
      }
    }
  }

  return out;
}

/** Nobody sells part of one of these. Half a hundred, a dozen and a half and 2.5 feet are fine. */
const WHOLE_UNITS: ReadonlySet<string> = new Set(['EA', 'BX', 'CS', 'CT', 'PK', 'BG', 'RL', 'PR']);

/** Problems that stop a quote until someone fixes them. A manager cannot approve past these. */
export const BLOCKING_CODES: ReadonlySet<string> = new Set([
  'CUSTOMER_UNKNOWN',
  'NO_PRICE',
  'UOM_UNKNOWN',
  'UOM_AMBIGUOUS',
  'ITEM_INACTIVE',
  'UNMATCHED_LINE',
  'MISSING_QTY',
  'FILE_NOT_READ',
]);

const REQUIRES_MANAGER_APPROVAL = new Set([
  'CRITICAL_CREDIT_HOLD',
  'MARGIN_FLOOR_BREACH',
  'OVER_APPROVAL_TOTAL',
  'NO_COST',
  'LOW_SKU_CONFIDENCE',
]);

export function classifySubmission(exceptions: RuleException[]): {
  canSubmit: boolean;
  requiresManagerApproval: boolean;
  blockingCodes: string[];
} {
  const unresolvedCritical = exceptions.filter((e) => e.severity === 'critical');
  const blocking = unresolvedCritical.filter((e) => BLOCKING_CODES.has(e.code));
  const managerOnly = unresolvedCritical.filter((e) => REQUIRES_MANAGER_APPROVAL.has(e.code));
  return {
    canSubmit: blocking.length === 0,
    requiresManagerApproval: blocking.length === 0 && managerOnly.length > 0,
    blockingCodes: blocking.map((b) => b.code),
  };
}

