import { describe, expect, it } from 'vitest';
import { compareOrder } from '../compare-order.js';

describe('packages/pricing — compareOrder', () => {
  const quoteLines = [
    {
      quoteLineId: 'ql-1',
      catalogItemId: 'item-a',
      sku: 'BOLT-A',
      baseQty: '100',
      unitPrice: '1.50',
      uom: 'EA',
    },
    {
      quoteLineId: 'ql-2',
      catalogItemId: 'item-b',
      sku: 'NUT-B',
      baseQty: '50',
      unitPrice: '0.40',
      uom: 'EA',
    },
  ];

  it('returns no diffs when PO matches quoted lines, ship-to, and validity date', () => {
    const diffs = compareOrder({
      quoteValidUntil: '2026-12-31',
      quoteShipTo: '123 Main St',
      orderDateIso: '2026-12-01',
      orderShipTo: ' 123 main st ',
      quoteLines,
      orderLines: [
        { orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: '100', unitPrice: '1.50', uom: 'EA' },
        { orderLineId: 'ol-2', lineNo: 2, catalogItemId: 'item-b', baseQty: '50', unitPrice: '0.40', uom: 'EA' },
      ],
    });
    expect(diffs).toEqual([]);
  });

  it('detects all 7 discrepancy kinds cleanly', () => {
    const diffs = compareOrder({
      quoteValidUntil: '2026-11-30',
      quoteShipTo: '123 Main St',
      orderDateIso: '2026-12-05',
      orderShipTo: '999 Dock Rd',
      quoteLines,
      orderLines: [
        { orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: '80', unitPrice: '1.25', uom: 'EA' },
        { orderLineId: 'ol-2', lineNo: 2, catalogItemId: 'item-extra', baseQty: '10', unitPrice: '5.00', uom: 'EA' },
        { orderLineId: 'ol-3', lineNo: 3, catalogItemId: null, baseQty: '1', unitPrice: null, uom: 'EA' },
        { orderLineId: 'ol-4', lineNo: 4, catalogItemId: 'item-a', baseQty: '0', unitPrice: '1.75', uom: 'EA' },
      ],
    });

    const kinds = diffs.map((d) => d.kind);
    expect(kinds).toContain('QUOTE_EXPIRED');
    expect(kinds).toContain('SHIP_TO_CHANGED');
    expect(kinds).toContain('QTY_CHANGED');
    expect(kinds).toContain('PRICE_BELOW_QUOTE');
    expect(kinds).toContain('PRICE_ABOVE_QUOTE');
    expect(kinds).toContain('NEW_LINE');
    expect(kinds).toContain('MISSING_LINE');

    const below = diffs.find((d) => d.kind === 'PRICE_BELOW_QUOTE');
    expect(below?.severity).toBe('critical');
  });

  const base = { quoteValidUntil: null, quoteShipTo: null, orderDateIso: '2026-12-01', orderShipTo: null };
  const box = { quoteLineId: 'ql-9', catalogItemId: 'item-a', sku: 'BOLT-A', baseQty: '500', unitPrice: '150.00', uom: 'BX', unitFactor: '100' };

  it('compares prices per base unit, so a price per each matches the same price per box', () => {
    const line = { orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: '500', uom: 'EA', unitFactor: '1' };
    expect(compareOrder({ ...base, quoteLines: [box], orderLines: [{ ...line, unitPrice: '1.50' }] })).toEqual([]);
    const [below] = compareOrder({ ...base, quoteLines: [box], orderLines: [{ ...line, unitPrice: '1.45' }] });
    expect(below).toMatchObject({ kind: 'PRICE_BELOW_QUOTE', severity: 'critical', data: { quotedPrice: '1.50', orderPrice: '1.45', uom: 'EA' } });
  });

  it('shows differences smaller than a cent', () => {
    const [d] = compareOrder({
      ...base,
      quoteLines: [{ ...box, baseQty: '100000', unitPrice: '0.0125', uom: 'EA', unitFactor: '1' }],
      orderLines: [{ orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: '100000', unitPrice: '0.0121', uom: 'EA', unitFactor: '1' }],
    });
    expect(d!.message).toEqual(expect.stringContaining('their price is $0.0121/EA, the quote had $0.0125/EA'));
  });

  it('asks for a check when units cannot be converted instead of comparing unlike prices', () => {
    const diffs = compareOrder({
      ...base,
      quoteLines: [box],
      orderLines: [{ orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: null, unitPrice: '1.50', uom: 'PALLET', unitFactor: null }],
    });
    expect(diffs).toHaveLength(2);
    expect(diffs.every((d) => d.severity === 'critical')).toBe(true);
    expect(diffs[0]).toMatchObject({ kind: 'QTY_CHANGED', data: { orderQty: null } });
    expect(diffs[1]).toMatchObject({ kind: 'PRICE_BELOW_QUOTE', data: { notComparable: true } });
  });

  it('blocks on a line whose item is not certain, with the suggestions to choose from', () => {
    const alternatives = [{ catalogItemId: 'item-a', sku: 'BOLT-A' }];
    const diffs = compareOrder({
      ...base,
      quoteLines: [],
      orderLines: [
        {
          orderLineId: 'ol-1', lineNo: 3, catalogItemId: null, baseQty: '5', unitPrice: null, uom: 'EA',
          matchReason: 'Two bolts fit: grade 5 and grade 8',
          alternatives,
        },
      ],
    });
    expect(diffs).toEqual([
      {
        kind: 'NEW_LINE',
        severity: 'critical',
        orderLineId: 'ol-1',
        message: 'Line 3: choose the item. Two bolts fit: grade 5 and grade 8',
        data: { needsChoice: true, alternatives },
      },
    ]);
  });

  it('accepts any quoted price of an item that was quoted at several quantities', () => {
    const quoteLines = [
      { ...box, uom: 'EA', unitFactor: '1', baseQty: '100', unitPrice: '1.50' },
      { ...box, quoteLineId: 'ql-10', uom: 'EA', unitFactor: '1', baseQty: '400', unitPrice: '1.20' },
    ];
    const ol = { orderLineId: 'ol-1', lineNo: 1, catalogItemId: 'item-a', baseQty: '500', uom: 'EA', unitFactor: '1' };
    expect(compareOrder({ ...base, quoteLines, orderLines: [{ ...ol, unitPrice: '1.20' }] })).toEqual([]);
    expect(compareOrder({ ...base, quoteLines, orderLines: [{ ...ol, unitPrice: '1.10' }] })[0]!.kind).toBe('PRICE_BELOW_QUOTE');
  });
});

