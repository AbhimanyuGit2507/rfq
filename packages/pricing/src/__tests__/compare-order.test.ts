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
});

