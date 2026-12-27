import type { ItemPricingData } from '@cd/contracts';
import { describe, expect, it } from 'vitest';
import { buildOrderDocument, buildQuoteDocument, convertOrderLine, OrderDocLine } from './erp-document.js';

const erp = { mapping: {}, needsErpItems: true };
const mapped = { mapping: { freightItemId: 'FRT', miscItemId: 'MISC' }, needsErpItems: true };
const head = { docType: 'SALES_ORDER' as const, reference: 'P1', erpCustomerId: 'C1', date: '2026-12-17' };
const synonyms = { box: 'BX', bx: 'BX', ea: 'EA' };

const bolt: ItemPricingData = {
  catalogItemId: 'i1',
  erpItemId: 'E1',
  sku: 'BOLT',
  baseUom: 'EA',
  conversions: [
    { uom: 'EA', factor: '1', sellable: true },
    { uom: 'BX', factor: '100', sellable: true },
  ],
  listPrice: null,
  standardCost: null,
  costUpdatedAt: null,
  categoryCode: null,
  isActive: true,
};
const line = (over: Partial<OrderDocLine> = {}): OrderDocLine => ({
  lineNo: 1,
  rawText: '10 bolts',
  qty: '10',
  uom: 'EA',
  poPrice: null,
  item: bolt,
  erpItemId: 'E1',
  description: 'Bolt',
  quoted: [{ baseQty: '500', unitPrice: '150', unitFactor: '100' }],
  decision: { removed: false, usePoPrice: false, useQuotedQty: false },
  ...over,
});
const order = (lines: OrderDocLine[], over: object = {}) =>
  buildOrderDocument({ head, lines, freight: null, uomSynonyms: synonyms, target: erp, ...over });

describe('buildQuoteDocument', () => {
  const lines = [
    { lineNo: 1, erpItemId: 'E1', sku: 'BOLT', description: 'Bolt', qty: '5', uom: 'BX', unitPrice: '150' },
    { lineNo: 2, erpItemId: null, sku: null, description: 'Custom gasket', qty: '3', uom: 'FT', unitPrice: '4' },
  ];
  const qHead = { ...head, docType: 'ESTIMATE' as const };

  it('names every line and charge that has no ERP item instead of dropping it', () => {
    const { problems } = buildQuoteDocument({ head: qHead, lines, freightAmount: '25', target: erp });
    expect(problems.map((p) => [p.code, p.lineNo])).toEqual([['LINE_NOT_MAPPED', 2], ['FREIGHT_NOT_MAPPED', undefined]]);
    expect(problems[0]!.message).toContain('Custom gasket');
    expect(problems[1]!.message).toContain('$25.00');
  });

  it('writes them on the mapped items, keeping quantity, price and unit', () => {
    const { doc, problems } = buildQuoteDocument({ head: qHead, lines, freightAmount: '25', target: mapped });
    expect(problems).toEqual([]);
    expect(doc.lines[1]).toEqual({ erpItemId: 'MISC', qty: '3', uom: 'EA', unitPrice: '4', description: 'Custom gasket (priced per FT)' });
    expect(doc.freight).toEqual({ erpItemId: 'FRT', amount: '25.00' });
  });

  it('exports unmapped lines and freight in CSV mode', () => {
    const { doc, problems } = buildQuoteDocument({ head: qHead, lines, freightAmount: '25', target: { mapping: {}, needsErpItems: false } });
    expect(problems).toEqual([]);
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines[1]).toMatchObject({ uom: 'FT', description: 'Custom gasket' });
    expect(doc.freight?.amount).toBe('25.00');
  });
});

describe('buildOrderDocument', () => {
  it('orders the PO quantity at the quoted price in the PO unit', () => {
    expect(order([line()]).doc.lines).toEqual([{ erpItemId: 'E1', qty: '10', uom: 'EA', unitPrice: '1.5', description: 'Bolt' }]);
    expect(order([line({ qty: '2', uom: 'box' })]).doc.lines[0]).toMatchObject({ qty: '2', uom: 'BX', unitPrice: '150' });
  });

  it('uses the PO price only after a person accepted it', () => {
    expect(order([line({ poPrice: '1.40' })]).doc.lines[0]!.unitPrice).toBe('1.5');
    const accepted = line({ poPrice: '1.40', decision: { removed: false, usePoPrice: true, useQuotedQty: false } });
    expect(order([accepted]).doc.lines[0]!.unitPrice).toBe('1.4');
  });

  it('does not fall back to the quoted price when an accepted PO price cannot be converted', () => {
    const accepted = line({ poPrice: null, decision: { removed: false, usePoPrice: true, useQuotedQty: false } });
    expect(order([accepted]).problems.map((p) => p.code)).toEqual(['PRICE_NOT_CONVERTED']);
  });

  it('can keep the quoted quantity', () => {
    const kept = line({ decision: { removed: false, usePoPrice: false, useQuotedQty: true } });
    expect(order([kept]).doc.lines[0]).toMatchObject({ qty: '500', uom: 'EA', unitPrice: '1.5' });
  });

  it('refuses unchosen items, unreadable units and unquoted items without an accepted price', () => {
    const { doc, problems } = order([
      line({ item: null, erpItemId: null, rawText: 'some bolt' }),
      line({ lineNo: 2, uom: 'PALLET' }),
      line({ lineNo: 3, quoted: [], poPrice: '2' }),
      line({ lineNo: 4, qty: null }),
    ]);
    expect(problems.map((p) => [p.code, p.lineNo])).toEqual([
      ['ITEM_NOT_CHOSEN', 1],
      ['QTY_NOT_CONVERTED', 2],
      ['NO_PRICE', 3],
      ['QTY_NOT_CONVERTED', 4],
    ]);
    expect(problems[0]!.message).toContain('some bolt');
    expect(doc.lines).toEqual([]);
  });

  it('leaves out a line only when a person removed it', () => {
    const removed = line({ lineNo: 2, item: null, erpItemId: null, decision: { removed: true, usePoPrice: false, useQuotedQty: false } });
    const res = order([line(), removed]);
    expect(res.problems).toEqual([]);
    expect(res.doc.lines).toHaveLength(1);
  });

  it('takes the price of the quantity break the order reaches', () => {
    const quoted = [
      { baseQty: '100', unitPrice: '2', unitFactor: '1' },
      { baseQty: '1000', unitPrice: '1', unitFactor: '1' },
    ];
    expect(order([line({ quoted, qty: '1000' })]).doc.lines[0]!.unitPrice).toBe('1');
    expect(order([line({ quoted, qty: '999' })]).doc.lines[0]!.unitPrice).toBe('2');
  });

  it('recalculates percentage freight on what was ordered', () => {
    const { doc } = order([line()], { freight: { mode: 'percent', pct: '10' }, target: mapped });
    expect(doc.freight).toEqual({ erpItemId: 'FRT', amount: '1.50' });
  });
});

describe('convertOrderLine', () => {
  it('assumes the base unit when the PO names none', () => {
    expect(convertOrderLine({ lineNo: 1, qty: '5', uom: null }, bolt, synonyms)).toMatchObject({ baseQty: '5.0000', sellUom: 'EA', priceFactor: '1' });
  });

  it('does not take a bare number for hundreds or thousands', () => {
    const perHundred = { ...bolt, baseUom: 'C', conversions: [{ uom: 'C', factor: '1', sellable: true }] };
    expect(convertOrderLine({ lineNo: 1, qty: '500', uom: null }, perHundred, synonyms)).toMatchObject({ baseQty: null, priceFactor: null, problem: expect.stringContaining('No unit') });
  });
});
