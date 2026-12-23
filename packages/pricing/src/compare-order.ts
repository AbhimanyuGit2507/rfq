import { dec } from './decimal.js';

export interface CompareQuoteLine {
  quoteLineId: string;
  catalogItemId: string;
  sku: string | null;
  baseQty: string;
  unitPrice: string;
  uom: string;
}

export interface CompareOrderLine {
  orderLineId: string;
  lineNo: number;
  catalogItemId: string | null;
  baseQty: string | null;
  unitPrice: string | null;
  uom: string | null;
}

export interface OrderDiffItem {
  kind:
    | 'QTY_CHANGED'
    | 'NEW_LINE'
    | 'MISSING_LINE'
    | 'PRICE_BELOW_QUOTE'
    | 'PRICE_ABOVE_QUOTE'
    | 'SHIP_TO_CHANGED'
    | 'QUOTE_EXPIRED';
  severity: 'info' | 'warning' | 'critical';
  orderLineId?: string;
  quoteLineId?: string;
  message: string;
  data?: Record<string, unknown>;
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
      message: `Purchase order received after quote validity date (${params.quoteValidUntil})`,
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
      message: `Ship-to differs from quote ("${params.orderShipTo}" vs "${params.quoteShipTo}")`,
      data: { quoteShipTo: params.quoteShipTo, orderShipTo: params.orderShipTo },
    });
  }

  const quoteByItem = new Map<string, { totalBaseQty: ReturnType<typeof dec>; unitPrice: string; firstLineId: string; sku: string | null }>();
  for (const ql of params.quoteLines) {
    const prev = quoteByItem.get(ql.catalogItemId);
    if (prev) {
      prev.totalBaseQty = prev.totalBaseQty.plus(dec(ql.baseQty));
    } else {
      quoteByItem.set(ql.catalogItemId, {
        totalBaseQty: dec(ql.baseQty),
        unitPrice: ql.unitPrice,
        firstLineId: ql.quoteLineId,
        sku: ql.sku,
      });
    }
  }

  const orderByItem = new Map<string, { totalBaseQty: ReturnType<typeof dec>; lines: CompareOrderLine[] }>();
  for (const ol of params.orderLines) {
    if (!ol.catalogItemId) {
      diffs.push({
        kind: 'NEW_LINE',
        severity: 'warning',
        orderLineId: ol.orderLineId,
        message: `Unmatched PO line #${ol.lineNo} not on quote`,
      });
      continue;
    }
    const prev = orderByItem.get(ol.catalogItemId);
    const q = ol.baseQty ? dec(ol.baseQty) : dec(0);
    if (prev) {
      prev.totalBaseQty = prev.totalBaseQty.plus(q);
      prev.lines.push(ol);
    } else {
      orderByItem.set(ol.catalogItemId, { totalBaseQty: q, lines: [ol] });
    }
  }

  for (const [itemId, ord] of orderByItem.entries()) {
    const qEntry = quoteByItem.get(itemId);
    const firstOrd = ord.lines[0]!;
    if (!qEntry) {
      diffs.push({
        kind: 'NEW_LINE',
        severity: 'warning',
        orderLineId: firstOrd.orderLineId,
        message: `PO line #${firstOrd.lineNo} item was not in the quoted version`,
        data: { catalogItemId: itemId },
      });
      continue;
    }

    if (!ord.totalBaseQty.eq(qEntry.totalBaseQty)) {
      diffs.push({
        kind: 'QTY_CHANGED',
        severity: 'warning',
        orderLineId: firstOrd.orderLineId,
        quoteLineId: qEntry.firstLineId,
        message: `SKU ${qEntry.sku ?? itemId}: PO base qty ${ord.totalBaseQty.toFixed()} differs from quoted ${qEntry.totalBaseQty.toFixed()}`,
        data: { quotedQty: qEntry.totalBaseQty.toFixed(), orderQty: ord.totalBaseQty.toFixed() },
      });
    }

    for (const ol of ord.lines) {
      if (ol.unitPrice !== null) {
        const poPrice = dec(ol.unitPrice);
        const qPrice = dec(qEntry.unitPrice);
        if (poPrice.lt(qPrice)) {
          diffs.push({
            kind: 'PRICE_BELOW_QUOTE',
            severity: 'critical',
            orderLineId: ol.orderLineId,
            quoteLineId: qEntry.firstLineId,
            message: `PO price $${poPrice.toFixed(2)} is below quoted $${qPrice.toFixed(2)}`,
            data: { quotedPrice: qPrice.toFixed(2), orderPrice: poPrice.toFixed(2) },
          });
        } else if (poPrice.gt(qPrice)) {
          diffs.push({
            kind: 'PRICE_ABOVE_QUOTE',
            severity: 'info',
            orderLineId: ol.orderLineId,
            quoteLineId: qEntry.firstLineId,
            message: `PO price $${poPrice.toFixed(2)} is above quoted $${qPrice.toFixed(2)}`,
            data: { quotedPrice: qPrice.toFixed(2), orderPrice: poPrice.toFixed(2) },
          });
        }
      }
    }
  }

  for (const [itemId, qEntry] of quoteByItem.entries()) {
    if (!orderByItem.has(itemId)) {
      diffs.push({
        kind: 'MISSING_LINE',
        severity: 'warning',
        quoteLineId: qEntry.firstLineId,
        message: `Quoted SKU ${qEntry.sku ?? itemId} is missing from PO`,
        data: { catalogItemId: itemId },
      });
    }
  }

  return diffs;
}

