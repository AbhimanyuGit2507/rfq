import { sameUnit } from '@cd/contracts';
import { dec } from './decimal.js';

export interface CompareQuoteLine {
  quoteLineId: string;
  /** The catalog item, or any other key an order line of the same thing has too. */
  catalogItemId: string;
  /** What to call it: the SKU, or the description when it has none. */
  sku: string | null;
  baseQty: string;
  unitPrice: string;
  uom: string;
  /** Base units in one `uom`. Without it, prices are compared only when both units are the same. */
  unitFactor?: string | null;
}

export interface CompareOrderLine {
  orderLineId: string;
  lineNo: number;
  /** Null when the item is not certain and a person has to choose it. */
  catalogItemId: string | null;
  /** Null when the quantity or its unit could not be read. */
  baseQty: string | null;
  unitPrice: string | null;
  /** The unit `unitPrice` is for. */
  uom: string | null;
  /** Base units in one `uom`, or null when the unit is unknown for this item. */
  unitFactor?: string | null;
  matchReason?: string | null;
  alternatives?: unknown[];
  /** Quoted lines without a catalog item, any of which this line may be. */
  quoteLines?: Array<{ quoteLineId: string; text: string }>;
}

export interface OrderDiffItem {
  kind:
    | 'QTY_CHANGED'
    | 'NEW_LINE'
    | 'MISSING_LINE'
    | 'DUPLICATE_PO'
    | 'PRICE_BELOW_QUOTE'
    | 'PRICE_ABOVE_QUOTE'
    | 'SHIP_TO_CHANGED'
    | 'QUOTE_EXPIRED'
    | 'NEWER_VERSION'
    | 'QUOTE_NOT_THEIRS'
    | 'ACCEPTED_ONLINE'
    | 'FILE_NOT_READ';
  severity: 'info' | 'warning' | 'critical';
  orderLineId?: string;
  quoteLineId?: string;
  message: string;
  data?: Record<string, unknown>;
}

type Dec = ReturnType<typeof dec>;

/** At least cents, and every further decimal the price really has. */
function money(value: Dec): string {
  const d = value.toDecimalPlaces(6);
  return d.toFixed(Math.max(2, d.decimalPlaces()));
}

/** The quoted price expressed in the PO line's unit, or null when the units cannot be related. */
function quotedPriceIn(ol: CompareOrderLine, ql: CompareQuoteLine): Dec | null {
  if (ql.unitFactor && ol.unitFactor) {
    return dec(ql.unitPrice).div(dec(ql.unitFactor)).mul(dec(ol.unitFactor)).toDecimalPlaces(6);
  }
  return ol.uom && sameUnit(ol.uom, ql.uom) ? dec(ql.unitPrice) : null;
}

/**
 * Pure PO-to-quote comparison (§18).
 * Compares by resolved catalogItemId, summing quantities in base units.
 */
export function compareOrder(params: {
  quoteValidUntil: string | null;
  quoteShipTo: string | null;
  orderDateIso: string;
  orderShipTo: string | null;
  quoteLines: CompareQuoteLine[];
  orderLines: CompareOrderLine[];
}): OrderDiffItem[] {
  const diffs: OrderDiffItem[] = [];

  if (params.quoteValidUntil && params.orderDateIso > params.quoteValidUntil) {
    diffs.push({
      kind: 'QUOTE_EXPIRED',
      severity: 'warning',
      message: `The quote was only valid until ${params.quoteValidUntil}`,
      data: { validUntil: params.quoteValidUntil, orderDate: params.orderDateIso },
    });
  }

  if (
    params.quoteShipTo &&
    params.orderShipTo &&
    params.quoteShipTo.trim().toLowerCase() !== params.orderShipTo.trim().toLowerCase()
  ) {
    diffs.push({
      kind: 'SHIP_TO_CHANGED',
      severity: 'warning',
      message: `Ship to ${params.orderShipTo}. The quote said ${params.quoteShipTo}`,
      data: { quoteShipTo: params.quoteShipTo, orderShipTo: params.orderShipTo },
    });
  }

  const quoteByItem = new Map<string, { totalBaseQty: Dec; lines: CompareQuoteLine[]; firstLineId: string; sku: string | null }>();
  for (const ql of params.quoteLines) {
    const prev = quoteByItem.get(ql.catalogItemId);
    if (prev) {
      prev.totalBaseQty = prev.totalBaseQty.plus(dec(ql.baseQty));
      prev.lines.push(ql);
    } else {
      quoteByItem.set(ql.catalogItemId, {
        totalBaseQty: dec(ql.baseQty),
        lines: [ql],
        firstLineId: ql.quoteLineId,
        sku: ql.sku,
      });
    }
  }

  const orderByItem = new Map<string, { totalBaseQty: Dec | null; lines: CompareOrderLine[] }>();
  for (const ol of params.orderLines) {
    if (!ol.catalogItemId) {
      diffs.push({
        kind: 'NEW_LINE',
        severity: 'critical',
        orderLineId: ol.orderLineId,
        message: `Line ${ol.lineNo}: choose the item${ol.matchReason ? `. ${ol.matchReason}` : ''}`,
        data: { needsChoice: true, alternatives: ol.alternatives ?? [], ...(ol.quoteLines?.length ? { quoteLines: ol.quoteLines } : {}) },
      });
      continue;
    }
    const prev = orderByItem.get(ol.catalogItemId);
    const q = ol.baseQty === null ? null : dec(ol.baseQty);
    if (prev) {
      prev.totalBaseQty = prev.totalBaseQty && q ? prev.totalBaseQty.plus(q) : null;
      prev.lines.push(ol);
    } else {
      orderByItem.set(ol.catalogItemId, { totalBaseQty: q, lines: [ol] });
    }
  }

  for (const [itemId, ord] of orderByItem.entries()) {
    const qEntry = quoteByItem.get(itemId);
    const firstOrd = ord.lines[0]!;
    if (!qEntry) {
      // Each line has a price of its own to accept, so each is asked about.
      for (const ol of ord.lines) {
        diffs.push({
          kind: 'NEW_LINE',
          severity: 'warning',
          orderLineId: ol.orderLineId,
          message: `Line ${ol.lineNo} was not on the quote`,
          data: { catalogItemId: itemId },
        });
      }
      continue;
    }

    if (ord.totalBaseQty === null) {
      for (const unread of ord.lines.filter((l) => l.baseQty === null)) {
        diffs.push({
          kind: 'QTY_CHANGED',
          severity: 'critical',
          orderLineId: unread.orderLineId,
          quoteLineId: qEntry.firstLineId,
          message: `${qEntry.sku ?? itemId}: the quantity or unit${unread.uom ? ` "${unread.uom}"` : ''} on line ${unread.lineNo} could not be read. The quote had ${qEntry.totalBaseQty.toFixed()}`,
          data: { quotedQty: qEntry.totalBaseQty.toFixed(), orderQty: null },
        });
      }
    } else if (!ord.totalBaseQty.eq(qEntry.totalBaseQty)) {
      diffs.push({
        kind: 'QTY_CHANGED',
        severity: 'warning',
        orderLineId: firstOrd.orderLineId,
        quoteLineId: qEntry.firstLineId,
        message: `${qEntry.sku ?? itemId}: they ordered ${ord.totalBaseQty.toFixed()}, the quote had ${qEntry.totalBaseQty.toFixed()}`,
        data: { quotedQty: qEntry.totalBaseQty.toFixed(), orderQty: ord.totalBaseQty.toFixed() },
      });
    }

    for (const ol of ord.lines) {
      if (ol.unitPrice === null) continue;
      const poPrice = dec(ol.unitPrice).toDecimalPlaces(6);
      const quoted = qEntry.lines.map((ql) => quotedPriceIn(ol, ql)).filter((p): p is Dec => p !== null);
      const refs = { orderLineId: ol.orderLineId, quoteLineId: qEntry.firstLineId };
      if (quoted.length === 0) {
        const quotedUom = qEntry.lines[0]!.uom;
        diffs.push({
          kind: 'PRICE_BELOW_QUOTE',
          severity: 'critical',
          ...refs,
          message: `${qEntry.sku ?? itemId}: their price is $${money(poPrice)} per ${ol.uom ?? 'unknown unit'}, ours is per ${quotedUom}. Check it by hand`,
          data: { notComparable: true, orderPrice: money(poPrice), uom: ol.uom, quotedUom },
        });
        continue;
      }
      // An item may be quoted at several quantities; any of those prices is a quoted price
      const low = quoted.reduce((a, b) => (b.lt(a) ? b : a));
      const high = quoted.reduce((a, b) => (b.gt(a) ? b : a));
      const uom = (ol.uom ?? qEntry.lines[0]!.uom).toUpperCase();
      if (poPrice.lt(low)) {
        diffs.push({
          kind: 'PRICE_BELOW_QUOTE',
          severity: 'critical',
          ...refs,
          message: `${qEntry.sku ?? itemId}: their price is $${money(poPrice)}/${uom}, the quote had $${money(low)}/${uom}`,
          data: { quotedPrice: money(low), orderPrice: money(poPrice), uom },
        });
      } else if (poPrice.gt(high)) {
        diffs.push({
          kind: 'PRICE_ABOVE_QUOTE',
          severity: 'info',
          ...refs,
          message: `${qEntry.sku ?? itemId}: their price is $${money(poPrice)}/${uom}, above the quoted $${money(high)}/${uom}`,
          data: { quotedPrice: money(high), orderPrice: money(poPrice), uom },
        });
      }
    }
  }

  for (const [itemId, qEntry] of quoteByItem.entries()) {
    if (!orderByItem.has(itemId)) {
      diffs.push({
        kind: 'MISSING_LINE',
        severity: 'warning',
        quoteLineId: qEntry.firstLineId,
        message: `${qEntry.sku ?? itemId} was quoted but not ordered`,
        data: { catalogItemId: itemId },
      });
    }
  }

  return diffs;
}
