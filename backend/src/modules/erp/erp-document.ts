import { currencySign, type DocType, type DraftErpDocument, type ItemPricingData } from '@cd/contracts';
import { convertUnits, dec, getUomFactor, requestedUnit, roundHalfUp } from '@cd/pricing';

/** ERP items that carry what the catalog has no item for. Set per connection by an admin. */
export interface ErpChargeMapping {
  freightItemId?: string | null;
  miscItemId?: string | null;
}

export interface DocumentProblem {
  code: string;
  message: string;
  lineNo?: number;
}

export interface BuiltDocument {
  doc: DraftErpDocument;
  /** Reasons the document must not be written. Nothing is ever left out of it silently. */
  problems: DocumentProblem[];
  /** Which line each line of the document was made from. */
  lineNos: number[];
}

export interface DocumentHead {
  docType: DocType;
  reference: string;
  erpCustomerId: string;
  date: string;
  expiry?: string;
  memo?: string;
  buyerPo?: string;
  shipTo?: string;
}

export interface Target {
  mapping: ErpChargeMapping;
  /** False for a CSV export: a person reads it, so unmapped charges may be named instead of mapped. */
  needsErpItems: boolean;
  /** What the amounts are in, for messages. */
  currency?: string;
}

export interface QuoteDocLine {
  lineNo: number;
  erpItemId: string | null;
  sku: string | null;
  description: string | null;
  qty: string;
  uom: string;
  unitPrice: string;
}

export interface OrderDocLine {
  lineNo: number;
  rawText: string;
  qty: string | null;
  uom: string | null;
  /** In the PO line's own unit. Null when there is none, or its unit cannot be converted. */
  poPrice: string | null;
  item: ItemPricingData | null;
  erpItemId: string | null;
  description: string | null;
  /** The quoted line without a catalog item that this one is, as a person matched them. */
  offCatalog?: { text: string; uom: string; unitPrice: string; qty: string } | null;
  /** Prices this item was quoted at. */
  quoted: Array<{ baseQty: string; unitPrice: string; unitFactor: string }>;
  /** What a person decided about this line's differences. */
  decision: { removed: boolean; usePoPrice: boolean; useQuotedQty: boolean };
}

export type FreightTerms = { mode: 'flat'; amount: string } | { mode: 'percent'; pct: string } | null;

function headFields(h: DocumentHead): Omit<DraftErpDocument, 'lines' | 'freight'> {
  return {
    docType: h.docType,
    reference: h.reference,
    erpCustomerId: h.erpCustomerId,
    date: h.date,
    expiry: h.expiry,
    memo: h.memo,
    buyerPo: h.buyerPo,
    shipToRef: h.shipTo,
  };
}

function freightLine(amount: string, target: Target, problems: DocumentProblem[]): DraftErpDocument['freight'] {
  if (dec(amount).lte(0)) return undefined;
  if (!target.mapping.freightItemId && target.needsErpItems) {
    problems.push({
      code: 'FREIGHT_NOT_MAPPED',
      message: `Freight of ${currencySign(target.currency)}${roundHalfUp(dec(amount), 2)} has no ERP item. Choose the freight item in the ERP settings.`,
    });
  }
  return { erpItemId: target.mapping.freightItemId ?? 'FREIGHT', amount: roundHalfUp(dec(amount), 2) };
}

/** A line the catalog has no item for goes to the ERP's general-purpose item. */
function offCatalogLine(
  l: Pick<QuoteDocLine, 'lineNo' | 'sku' | 'description' | 'qty' | 'uom' | 'unitPrice'>,
  target: Target,
  problems: DocumentProblem[],
): DraftErpDocument['lines'][number] {
  const text = l.description ?? l.sku ?? `Line ${l.lineNo}`;
  if (!target.mapping.miscItemId && target.needsErpItems) {
    problems.push({
      code: 'LINE_NOT_MAPPED',
      message: `Line ${l.lineNo} ("${text}") is not a catalog item. Choose a catalog item, or set the ERP item for non-catalog lines in the ERP settings.`,
      lineNo: l.lineNo,
    });
  }
  // The general-purpose ERP item has no unit set, so the quoted unit goes in the description
  const isEach = l.uom.toUpperCase() === 'EA';
  return {
    erpItemId: target.mapping.miscItemId ?? '',
    qty: l.qty,
    uom: target.needsErpItems ? 'EA' : l.uom,
    unitPrice: l.unitPrice,
    description: isEach || !target.needsErpItems ? text : `${text} (priced per ${l.uom})`,
  };
}

/** The estimate or sales order for a quote version, line by line as quoted. */
export function buildQuoteDocument(params: {
  head: DocumentHead;
  lines: QuoteDocLine[];
  freightAmount: string;
  target: Target;
}): BuiltDocument {
  const { target } = params;
  const problems: DocumentProblem[] = [];
  const lines = params.lines.map((l): DraftErpDocument['lines'][number] => {
    if (l.erpItemId) {
      return { erpItemId: l.erpItemId, qty: l.qty, uom: l.uom, unitPrice: l.unitPrice, description: l.description ?? undefined };
    }
    return offCatalogLine(l, target, problems);
  });
  const freight = freightLine(params.freightAmount, target, problems);
  return { doc: { ...headFields(params.head), lines, freight }, problems, lineNos: params.lines.map((l) => l.lineNo) };
}

export interface ConvertedOrderLine {
  sellQty: string;
  sellUom: string;
  sellFactor: string;
  baseQty: string | null;
  /** Unit the PO price is for, and how many base units it holds. */
  priceUom: string;
  priceFactor: string | null;
  problem: string | null;
}

/** Turns the PO's quantity and unit into the item's own units. */
export function convertOrderLine(
  line: Pick<OrderDocLine, 'lineNo' | 'qty' | 'uom'>,
  item: ItemPricingData,
  uomSynonyms: Record<string, string>,
): ConvertedOrderLine {
  const raw = line.uom?.trim() || null;
  if (!raw && ['C', 'M'].includes(item.baseUom.toUpperCase())) {
    const per = item.baseUom.toUpperCase() === 'C' ? 'hundred' : 'thousand';
    return { sellQty: '0', sellUom: item.baseUom, sellFactor: '1', baseQty: null, priceUom: item.baseUom, priceFactor: null, problem: `No unit was given, and ${item.sku ?? 'this item'} is priced per ${per}` };
  }
  const named = raw ? requestedUnit(item, raw, uomSynonyms) : item.baseUom.toUpperCase();
  const factor = getUomFactor(item, named);
  const unread: ConvertedOrderLine = {
    sellQty: '0',
    sellUom: named,
    sellFactor: '1',
    baseQty: null,
    priceUom: named,
    priceFactor: factor ? factor.toFixed() : null,
    problem: null,
  };
  if (line.qty === null || dec(line.qty).lte(0)) return { ...unread, problem: 'the quantity is missing' };
  const res = convertUnits(item, line.qty, raw, uomSynonyms, { lineNo: line.lineNo });
  const critical = res.exceptions.find((e) => e.severity === 'critical');
  if (critical || !factor) {
    return { ...unread, problem: critical?.message ?? `unit "${raw}" is not known for ${item.sku ?? 'this item'}` };
  }
  return {
    ...unread,
    sellQty: res.sellQty,
    sellUom: res.sellUom,
    sellFactor: res.conversionFactor,
    baseQty: res.baseQty,
  };
}

/** The price quoted for the largest quantity not above the ordered one, as with a quantity break. */
function quotedBasePrice(line: OrderDocLine, baseQty: string) {
  const byQty = [...line.quoted].sort((a, b) => dec(a.baseQty).cmp(dec(b.baseQty)));
  const reached = byQty.filter((q) => dec(q.baseQty).lte(dec(baseQty)));
  const q = reached.at(-1) ?? byQty[0];
  return q ? dec(q.unitPrice).div(dec(q.unitFactor)) : null;
}

/** The sales order for a purchase order: what the buyer ordered, at the prices a person accepted. */
export function buildOrderDocument(params: {
  head: DocumentHead;
  lines: OrderDocLine[];
  freight: FreightTerms;
  uomSynonyms: Record<string, string>;
  target: Target;
}): BuiltDocument {
  const problems: DocumentProblem[] = [];
  const lines: DraftErpDocument['lines'] = [];
  const lineNos: number[] = [];
  let subtotal = dec(0);
  const add = (lineNo: number, line: DraftErpDocument['lines'][number]) => {
    subtotal = subtotal.plus(dec(roundHalfUp(dec(line.unitPrice).mul(dec(line.qty)), 2)));
    lines.push(line);
    lineNos.push(lineNo);
  };

  for (const l of params.lines) {
    if (l.decision.removed) continue;
    const fail = (code: string, message: string) => problems.push({ code, message: `Line ${l.lineNo}: ${message}`, lineNo: l.lineNo });
    if (!l.item && l.offCatalog) {
      const q = l.offCatalog;
      if (!l.decision.useQuotedQty && (l.qty === null || dec(l.qty).lte(0))) {
        fail('QTY_NOT_CONVERTED', 'the quantity is missing');
      } else if (!l.decision.useQuotedQty && l.uom && l.uom.trim().toUpperCase() !== q.uom.toUpperCase()) {
        fail('QTY_NOT_CONVERTED', `they ordered by ${l.uom}, it was quoted by ${q.uom}. Keep the quoted quantity, or remove the line`);
      } else {
        const unitPrice = l.decision.usePoPrice && l.poPrice !== null ? l.poPrice : q.unitPrice;
        add(l.lineNo, offCatalogLine({ lineNo: l.lineNo, sku: null, description: q.text, qty: l.decision.useQuotedQty ? q.qty : l.qty!, uom: q.uom, unitPrice }, params.target, problems));
      }
      continue;
    }
    if (!l.item || !l.erpItemId) {
      fail('ITEM_NOT_CHOSEN', `choose the item for "${l.rawText}"`);
      continue;
    }
    const conv = convertOrderLine(l, l.item, params.uomSynonyms);
    let qty = conv.sellQty;
    let uom = conv.sellUom;
    let factor = dec(conv.sellFactor);
    let baseQty = conv.baseQty;
    if (l.decision.useQuotedQty && l.quoted.length > 0) {
      qty = l.quoted.reduce((sum, q) => sum.plus(dec(q.baseQty)), dec(0)).toFixed();
      baseQty = qty;
      uom = l.item.baseUom.toUpperCase();
      factor = dec(1);
    }
    if (baseQty === null) {
      fail('QTY_NOT_CONVERTED', conv.problem ?? 'the quantity could not be converted');
      continue;
    }

    const quoted = quotedBasePrice(l, baseQty);
    let perBase = quoted;
    if (l.decision.usePoPrice && (l.poPrice !== null || quoted)) {
      if (l.poPrice === null || !conv.priceFactor) {
        fail('PRICE_NOT_CONVERTED', 'the accepted PO price is for a unit that cannot be converted; use the quoted price');
        continue;
      }
      perBase = dec(l.poPrice).div(dec(conv.priceFactor));
    }
    if (!perBase) {
      fail('NO_PRICE', 'this item was not quoted and no PO price was accepted. Accept the PO price, remove the line, or add it to the quote');
      continue;
    }
    const unitPrice = perBase.mul(factor).toDecimalPlaces(6);
    add(l.lineNo, { erpItemId: l.erpItemId, qty, uom, unitPrice: unitPrice.toFixed(), description: l.description ?? undefined });
  }

  if (lines.length === 0 && problems.length === 0) {
    problems.push({ code: 'NO_LINES', message: 'Every line of this order was removed' });
  }
  const amount =
    params.freight?.mode === 'percent'
      ? subtotal.mul(dec(params.freight.pct)).div(100).toFixed()
      : (params.freight?.amount ?? '0');
  const freight = freightLine(amount, params.target, problems);
  return { doc: { ...headFields(params.head), lines, freight }, problems, lineNos };
}
