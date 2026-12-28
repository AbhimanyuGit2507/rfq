import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ItemPricingData, LiveCommercialSnapshot, PricedLine } from '@cd/contracts';
import {
  classifySubmission,
  computeLine,
  computeTotals,
  convertUnits,
  dec,
  evaluateRules,
  getUomFactor,
  PriceRuleInput,
  resolvePrice,
  ThresholdConfig,
} from '../index.js';

const boltItem: ItemPricingData = {
  catalogItemId: '11111111-1111-1111-1111-111111111111',
  erpItemId: 'ERP-BOLT-1',
  sku: 'HB-050-13-200-304',
  baseUom: 'EA',
  conversions: [
    { uom: 'EA', factor: '1', sellable: false },
    { uom: 'BX', factor: '12', sellable: true },
    { uom: 'CS', factor: '144', sellable: true },
  ],
  listPrice: '1.500000',
  standardCost: '1.000000',
  costUpdatedAt: '2026-12-01',
  categoryCode: 'fasteners',
  isActive: true,
};

const defaultThresholds: ThresholdConfig = {
  confidenceGreen: 0.85,
  marginFloor: '0.22',
  categoryMarginFloors: {},
  qtyAnomalyMultiplier: '3',
  costStaleDays: 30,
  volatileCategories: ['copper'],
  requireShipTo: false,
  requireDueDate: false,
  approvalTotal: null,
};

describe('packages/pricing — §15.7 Test Vectors', () => {
  it('1. Clean conversion: 24 EA -> 2 BX @ $18.00/BX = $36.00', () => {
    const conv = convertUnits(boltItem, '24', 'EA');
    expect(conv.sellQty).toBe('2');
    expect(conv.sellUom).toBe('BX');
    expect(conv.conversionFactor).toBe('12.000000');
    expect(conv.exceptions.some((e) => e.code === 'UOM_CONVERSION_APPLIED')).toBe(true);

    const price = resolvePrice(boltItem, null, conv.sellQty, conv.sellUom, null, [], '2026-12-16');
    expect(price.unitPrice).toBe('18.000000');
    const calc = computeLine(conv.sellQty, price.unitPrice, price.unitCost);
    expect(calc.extendedPrice).toBe('36.00');
  });

  it('2. Broken pack: 18 EA -> 2 BX ($36.00) + BROKEN_PACK_WARNING', () => {
    const conv = convertUnits(boltItem, '18', 'EA');
    expect(conv.sellQty).toBe('2');
    expect(conv.sellUom).toBe('BX');
    const warn = conv.exceptions.find((e) => e.code === 'BROKEN_PACK_WARNING');
    expect(warn).toBeDefined();
    expect(warn?.data?.requested).toBe('18');
    expect(warn?.data?.delivered).toBe('24');
  });

  it('3. Hundred unit: 5 C @ $12.00/C, base EA, C=100 sellable -> 5 C (500 EA), $60.00', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [
        { uom: 'EA', factor: '1', sellable: false },
        { uom: 'C', factor: '100', sellable: true },
      ],
      listPrice: '0.120000',
    };
    const conv = convertUnits(item, '5', 'C');
    expect(conv.sellQty).toBe('5');
    expect(conv.sellUom).toBe('C');
    expect(conv.baseQty).toBe('500.0000');
    const price = resolvePrice(item, null, conv.sellQty, conv.sellUom, null, [], '2026-12-16');
    expect(price.unitPrice).toBe('12.000000');
    expect(computeLine(conv.sellQty, price.unitPrice, null).extendedPrice).toBe('60.00');
  });

  it('4. Percent off list: list $40.00, 15% off -> $34.00', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
      listPrice: '40.000000',
    };
    const rule: PriceRuleInput = {
      id: 'R-12',
      customerId: 'cust-1',
      catalogItemId: item.catalogItemId,
      categoryCode: null,
      ruleType: 'PCT_OFF_LIST',
      rulePayload: { pct: '15' },
      priority: 100,
      effectiveFrom: null,
      effectiveTo: null,
      source: 'ADMIN',
    };
    const res = resolvePrice(item, { id: 'cust-1', priceLevel: null }, '1', 'EA', null, [rule], '2026-12-16');
    expect(res.unitPrice).toBe('34.000000');
    expect(res.priceSource).toBe('LOCAL_RULE');
  });

  it('5. Cost plus: cost $8.00, +25% -> $10.00, margin 20.000000%', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
      standardCost: '8.000000',
      listPrice: '20.000000',
    };
    const rule: PriceRuleInput = {
      id: 'R-CP',
      customerId: 'cust-1',
      catalogItemId: null,
      categoryCode: null,
      ruleType: 'COST_PLUS_PCT',
      rulePayload: { pct: '25', cost_basis: 'standard' },
      priority: 100,
      effectiveFrom: null,
      effectiveTo: null,
      source: 'ADMIN',
    };
    const res = resolvePrice(item, { id: 'cust-1', priceLevel: null }, '1', 'EA', null, [rule], '2026-12-16');
    expect(res.unitPrice).toBe('10.000000');
    const calc = computeLine('1', res.unitPrice, res.unitCost);
    expect(calc.margin).toBe('0.200000');
  });

  it('6. Quantity break: qty 250 EA, breaks 1->2.00, 100->1.80, 500->1.50 -> $1.80, $450.00', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
    };
    const rule: PriceRuleInput = {
      id: 'R-QB',
      customerId: null,
      catalogItemId: item.catalogItemId,
      categoryCode: null,
      ruleType: 'QTY_BREAK',
      rulePayload: {
        uom: 'EA',
        breaks: [
          { min_qty: '1', unit_price: '2.00' },
          { min_qty: '100', unit_price: '1.80' },
          { min_qty: '500', unit_price: '1.50' },
        ],
      },
      priority: 100,
      effectiveFrom: null,
      effectiveTo: null,
      source: 'ERP_IMPORT',
    };
    const res = resolvePrice(item, null, '250', 'EA', null, [rule], '2026-12-16');
    expect(res.unitPrice).toBe('1.800000');
    expect(res.priceSource).toBe('CATALOG_TIER');
    expect(computeLine('250', res.unitPrice, res.unitCost).extendedPrice).toBe('450.00');
  });

  it('7. Margin floor breach: price $10.00, cost $7.50, floor 30% -> margin 25%, MARGIN_FLOOR_BREACH', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
    };
    const calc = computeLine('1', '10.000000', '7.500000');
    expect(calc.margin).toBe('0.250000');
    const line: PricedLine = {
      lineNo: 1,
      catalogItemId: item.catalogItemId,
      requestedQty: '1',
      requestedUom: 'EA',
      qty: '1',
      uom: 'EA',
      conversionFactor: '1.000000',
      baseQty: '1.0000',
      unitPrice: '10.000000',
      priceSource: 'MANUAL',
      priceSourceRef: null,
      priceExplanation: 'Manual',
      unitCost: '7.500000',
      costSource: 'STANDARD_COST',
      extendedPrice: calc.extendedPrice,
      margin: calc.margin,
      isFreight: false,
    };
    const quote = computeTotals([line], null);
    const ex = evaluateRules({
      quote,
      lineContexts: [
        {
          line,
          item,
          matchConfidence: 0.99,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'table',
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
      ],
      customer: { id: 'c1', creditLimit: null, openBalance: null, creditHold: false },
      header: { shipTo: 'WH1', requestedDate: '2026-12-20' },
      live: null,
      thresholds: { ...defaultThresholds, marginFloor: '0.30' },
      todayIso: '2026-12-16',
    });
    expect(ex.some((e) => e.code === 'MARGIN_FLOOR_BREACH' && e.severity === 'critical')).toBe(true);
    expect(classifySubmission(ex).requiresManagerApproval).toBe(true);
  });

  it('sends a quote over the approval total to a manager, and one at it does not', () => {
    const quote = (total: string) => ({ ...computeTotals([], null), total });
    const codes = (total: string, approvalTotal: string | null) =>
      evaluateRules({
        quote: quote(total), lineContexts: [], live: null, todayIso: '2026-12-16',
        customer: { id: 'c1', creditLimit: null, openBalance: null, creditHold: false },
        header: { shipTo: null, requestedDate: null },
        thresholds: { ...defaultThresholds, approvalTotal },
      }).filter((e) => e.code === 'OVER_APPROVAL_TOTAL');
    expect(codes('1000.00', '1000')).toHaveLength(0);
    expect(codes('99999.00', null)).toHaveLength(0);
    const over = codes('1000.01', '1000');
    expect(over[0]?.message).toBe('Quotes over 1,000.00 go to a manager');
    expect(classifySubmission(over)).toMatchObject({ canSubmit: true, requiresManagerApproval: true });
  });

  it('8. Rounding: 3 @ $0.3333 -> $1.00', () => {
    expect(computeLine('3', '0.3333', null).extendedPrice).toBe('1.00');
  });

  it('9. Credit check: limit 50k, bal 42k, openOrders 5k, quote 4k -> exposure 51k, CRITICAL_CREDIT_HOLD', () => {
    const line: PricedLine = {
      lineNo: 1,
      catalogItemId: boltItem.catalogItemId,
      requestedQty: '1',
      requestedUom: 'BX',
      qty: '1',
      uom: 'BX',
      conversionFactor: '12.000000',
      baseQty: '12.0000',
      unitPrice: '4000.000000',
      priceSource: 'MANUAL',
      priceSourceRef: null,
      priceExplanation: 'Manual',
      unitCost: '2000.000000',
      costSource: 'STANDARD_COST',
      extendedPrice: '4000.00',
      margin: '0.500000',
      isFreight: false,
    };
    const quote = computeTotals([line], null);
    const ex = evaluateRules({
      quote,
      lineContexts: [
        {
          line,
          item: boltItem,
          matchConfidence: 0.99,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'table',
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
      ],
      customer: { id: 'c1', creditLimit: '50000', openBalance: '42000', creditHold: false },
      header: { shipTo: 'Main', requestedDate: null },
      live: {
        at: '2026-12-16T00:00:00Z',
        live: true,
        items: {},
        customer: {
          creditLimit: '50000',
          openBalance: '42000',
          openOrders: '5000',
          creditHold: false,
        },
      },
      thresholds: defaultThresholds,
      todayIso: '2026-12-16',
    });
    const creditEx = ex.find((e) => e.code === 'CRITICAL_CREDIT_HOLD');
    expect(creditEx).toBeDefined();
    expect(creditEx?.data?.exposure).toBe('51000.00');
  });

  it('10. Quantity anomaly: avg 40 over 5 orders, req 400, multiplier 3 -> QTY_ANOMALY', () => {
    const line: PricedLine = {
      lineNo: 1,
      catalogItemId: boltItem.catalogItemId,
      requestedQty: '400',
      requestedUom: 'EA',
      qty: '400',
      uom: 'EA',
      conversionFactor: '1.000000',
      baseQty: '400.0000',
      unitPrice: '2.000000',
      priceSource: 'CATALOG_BASE',
      priceSourceRef: null,
      priceExplanation: 'Catalog',
      unitCost: '1.000000',
      costSource: 'STANDARD_COST',
      extendedPrice: '800.00',
      margin: '0.500000',
      isFreight: false,
    };
    const itemEa: ItemPricingData = { ...boltItem, conversions: [{ uom: 'EA', factor: '1', sellable: true }] };
    const ex = evaluateRules({
      quote: computeTotals([line], null),
      lineContexts: [
        {
          line,
          item: itemEa,
          matchConfidence: 0.99,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'table',
          customerAvgQty: '40',
          customerOrderCount: 5,
          unitExceptions: [],
          priceExceptions: [],
        },
      ],
      customer: { id: 'c1', creditLimit: null, openBalance: null, creditHold: false },
      header: { shipTo: null, requestedDate: null },
      live: null,
      thresholds: defaultThresholds,
      todayIso: '2026-12-16',
    });
    expect(ex.some((e) => e.code === 'QTY_ANOMALY')).toBe(true);
  });

  it('11. Ambiguous unit M on item with EA, BX only -> UOM_AMBIGUOUS', () => {
    const conv = convertUnits(boltItem, '5', 'M');
    expect(conv.exceptions.some((e) => e.code === 'UOM_AMBIGUOUS' && e.severity === 'critical')).toBe(true);
  });

  it('takes the live price for the quantity asked for', () => {
    const item: ItemPricingData = { ...boltItem, conversions: [{ uom: 'EA', factor: '1', sellable: true }, { uom: 'BX', factor: '50', sellable: true }] };
    const live: LiveCommercialSnapshot = {
      at: '2026-12-16T10:00:00Z',
      live: true,
      items: {
        [item.erpItemId!]: {
          erpItemId: item.erpItemId!,
          unitPrice: '10.00',
          priceKind: 'standard',
          priceBreaks: [
            { minQty: '500', unitPrice: '6.00', priceKind: 'contract' },
            { minQty: '100', unitPrice: '7.50', priceKind: 'contract' },
          ],
          priceUom: 'EA',
          isActive: true,
          validUoms: ['EA'],
        },
      },
    };
    const at = (qty: string, uom: string) => resolvePrice(item, null, qty, uom, live, [], '2026-12-16');
    expect(Number(at('99', 'EA').unitPrice)).toBe(10);
    expect(Number(at('100', 'EA').unitPrice)).toBe(7.5);
    expect(at('100', 'EA').priceSource).toBe('ERP_CONTRACT');
    // 10 boxes are 500 pieces, and the price is for a box.
    expect(Number(at('10', 'BX').unitPrice)).toBe(300);
  });

  it('12. Live wins: live contract $9.10 vs local rule $9.50 -> $9.10 ERP_CONTRACT', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
    };
    const rule: PriceRuleInput = {
      id: 'R-950',
      customerId: 'c1',
      catalogItemId: item.catalogItemId,
      categoryCode: null,
      ruleType: 'FIXED_PRICE',
      rulePayload: { unit_price: '9.50', uom: 'EA' },
      priority: 1,
      effectiveFrom: null,
      effectiveTo: null,
      source: 'ADMIN',
    };
    const live: LiveCommercialSnapshot = {
      at: '2026-12-16T00:00:00Z',
      live: true,
      items: {
        'ERP-BOLT-1': {
          erpItemId: 'ERP-BOLT-1',
          unitPrice: '9.10',
          priceUom: 'EA',
          isActive: true,
          validUoms: ['EA'],
        },
      },
    };
    const res = resolvePrice(item, { id: 'c1', priceLevel: null }, '1', 'EA', live, [rule], '2026-12-16');
    expect(res.unitPrice).toBe('9.100000');
    expect(res.priceSource).toBe('ERP_CONTRACT');
  });

  it('13. Expired rule (effective_to yesterday) -> ignored', () => {
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
      listPrice: '20.000000',
    };
    const expiredRule: PriceRuleInput = {
      id: 'R-EXP',
      customerId: 'c1',
      catalogItemId: item.catalogItemId,
      categoryCode: null,
      ruleType: 'FIXED_PRICE',
      rulePayload: { unit_price: '5.00', uom: 'EA' },
      priority: 1,
      effectiveFrom: null,
      effectiveTo: '2026-12-15',
      source: 'ADMIN',
    };
    const res = resolvePrice(item, { id: 'c1', priceLevel: null }, '1', 'EA', null, [expiredRule], '2026-12-16');
    expect(res.unitPrice).toBe('20.000000');
    expect(res.priceSource).toBe('CATALOG_BASE');
  });

  it('14. Freight pct: subtotal $1,234.56, freight 5% -> $61.73, total $1,296.29', () => {
    const line: PricedLine = {
      lineNo: 1,
      catalogItemId: boltItem.catalogItemId,
      requestedQty: '1',
      requestedUom: 'EA',
      qty: '1',
      uom: 'EA',
      conversionFactor: '1.000000',
      baseQty: '1.0000',
      unitPrice: '1234.560000',
      priceSource: 'MANUAL',
      priceSourceRef: null,
      priceExplanation: 'Manual',
      unitCost: null,
      costSource: null,
      extendedPrice: '1234.56',
      margin: null,
      isFreight: false,
    };
    const quote = computeTotals([line], { mode: 'pct', value: '5', label: 'Freight' });
    expect(quote.subtotal).toBe('1234.56');
    expect(quote.freightAmount).toBe('61.73');
    expect(quote.total).toBe('1296.29');
  });
});

describe('packages/pricing — additional branch coverage & edge cases', () => {
  it('handles null UOM (UOM_ASSUMED), unknown UOM, PRICE_LEVEL, customer category/wide/tenant rules, NO_PRICE, and all evaluateRules branches', () => {
    const assumed = convertUnits(boltItem, '5', null);
    expect(assumed.sellUom).toBe('EA');
    expect(assumed.exceptions[0]?.code).toBe('UOM_ASSUMED');

    const unknown = convertUnits(boltItem, '5', 'PALLET');
    expect(unknown.exceptions[0]?.code).toBe('UOM_UNKNOWN');

    const noPriceItem: ItemPricingData = {
      ...boltItem,
      listPrice: null,
      standardCost: null,
      isActive: false,
      costUpdatedAt: '2026-01-01',
      categoryCode: 'copper',
      conversions: [{ uom: 'EA', factor: '1', sellable: true }],
    };

    const rules: PriceRuleInput[] = [
      {
        id: 'R-LVL',
        customerId: null,
        catalogItemId: null,
        categoryCode: null,
        ruleType: 'PRICE_LEVEL',
        rulePayload: { level: 'Wholesale', pct: '-10' },
        priority: 50,
        effectiveFrom: '2026-01-01',
        effectiveTo: '2027-01-01',
        source: 'ADMIN',
      },
      {
        id: 'R-CAT',
        customerId: 'c2',
        catalogItemId: null,
        categoryCode: 'copper',
        ruleType: 'PCT_OFF_LIST',
        rulePayload: { pct: '10' },
        priority: 10,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
      },
      {
        id: 'R-CUST',
        customerId: 'c3',
        catalogItemId: null,
        categoryCode: null,
        ruleType: 'FIXED_PRICE',
        rulePayload: { unit_price: '4.00', uom: 'EA' },
        priority: 20,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
      },
    ];

    const noPriceRes = resolvePrice(noPriceItem, { id: 'c1', priceLevel: null }, '2', 'EA', null, [], '2026-12-16');
    expect(noPriceRes.priceSource).toBe('MANUAL');
    expect(noPriceRes.exceptions.some((e) => e.code === 'NO_PRICE')).toBe(true);
    expect(noPriceRes.exceptions.some((e) => e.code === 'NO_COST')).toBe(true);

    const catRes = resolvePrice({ ...noPriceItem, listPrice: '10.00' }, { id: 'c2', priceLevel: null }, '2', 'EA', null, rules, '2026-12-16');
    expect(catRes.unitPrice).toBe('9.000000');

    const custRes = resolvePrice({ ...noPriceItem, listPrice: '10.00' }, { id: 'c3', priceLevel: null }, '2', 'EA', null, rules, '2026-12-16');
    expect(custRes.unitPrice).toBe('4.000000');

    const lvlRes = resolvePrice({ ...noPriceItem, listPrice: '10.00' }, { id: 'c4', priceLevel: 'Wholesale' }, '2', 'EA', null, rules, '2026-12-16');
    expect(lvlRes.unitPrice).toBe('9.000000');

    const liveCostRes = resolvePrice(
      { ...noPriceItem, listPrice: '10.00' },
      null,
      '2',
      'EA',
      {
        at: '2026-12-16T00:00:00Z',
        live: true,
        items: { 'ERP-BOLT-1': { erpItemId: 'ERP-BOLT-1', unitCost: '3.00', priceUom: 'EA', qtyAvailable: '1', isActive: false, validUoms: ['EA'] } },
      },
      [
        {
          id: 'R-LIVE-CP',
          customerId: null,
          catalogItemId: null,
          categoryCode: null,
          ruleType: 'COST_PLUS_PCT',
          rulePayload: { pct: '50', cost_basis: 'live' },
          priority: 1,
          effectiveFrom: null,
          effectiveTo: null,
          source: 'ADMIN',
        },
      ],
      '2026-12-16',
    );
    expect(liveCostRes.unitPrice).toBe('4.500000');

    // Evaluate all remaining rule branches: CUSTOMER_UNKNOWN, MISSING_REQUIRED_FIELDS, SCAN_SOURCE, UNMATCHED_LINE, DUPLICATE_LINE, STALE_COST_ALERT, INSUFFICIENT_STOCK, MISSING_QTY, LOW_SKU_CONFIDENCE
    const l1: PricedLine = {
      lineNo: 1,
      catalogItemId: noPriceItem.catalogItemId,
      requestedQty: null,
      requestedUom: 'EA',
      qty: '10',
      uom: 'EA',
      conversionFactor: '1.000000',
      baseQty: '10.0000',
      unitPrice: '5.000000',
      priceSource: 'MANUAL',
      priceSourceRef: null,
      priceExplanation: 'Manual',
      unitCost: null,
      costSource: null,
      extendedPrice: '50.00',
      margin: null,
      isFreight: false,
    };
    const l2: PricedLine = { ...l1, lineNo: 2, catalogItemId: null, requestedQty: '1', unitPrice: '0' };
    const l3: PricedLine = { ...l1, lineNo: 3, requestedQty: '1' };
    const freightLine: PricedLine = { ...l1, lineNo: 4, isFreight: true };

    const quote = computeTotals([l1, l2, l3, freightLine], { mode: 'flat', value: '25.00', label: 'Freight' });
    expect(quote.freightAmount).toBe('25.00');
    expect(quote.blendedMargin).toBeNull();

    const allEx = evaluateRules({
      quote,
      lineContexts: [
        {
          line: l1,
          item: noPriceItem,
          matchConfidence: 0.5,
          conflicts: [{ attribute: 'material', requested: 'stainless_316', item: 'stainless_304' }],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'scan',
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
        {
          line: l2,
          item: null,
          matchConfidence: 0,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'free_text',
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
        {
          line: l3,
          item: noPriceItem,
          matchConfidence: 0.7,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: 'table',
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
        {
          line: freightLine,
          item: null,
          matchConfidence: null,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: null,
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
      ],
      customer: null,
      header: { shipTo: null, requestedDate: null, fileProblems: ['“list.pdf” is protected'], requirements: ['Pipe shall have end caps', 'b', 'c', 'd', 'e'] },
      live: {
        at: '2026-12-16T00:00:00Z',
        live: true,
        items: {
          'ERP-BOLT-1': { erpItemId: 'ERP-BOLT-1', qtyAvailable: '1', isActive: false, validUoms: ['EA'] },
        },
      },
      thresholds: { ...defaultThresholds, requireShipTo: true, requireDueDate: true },
      todayIso: '2026-12-16',
    });

    const codes = new Set(allEx.map((e) => e.code));
    expect(codes.has('CUSTOMER_UNKNOWN')).toBe(true);
    expect(codes.has('MISSING_REQUIRED_FIELDS')).toBe(true);
    expect(allEx.find((e) => e.code === 'FILE_NOT_READ')?.message).toContain('“list.pdf” is protected');
    const rulesForGoods = allEx.find((e) => e.code === 'BUYER_REQUIREMENTS');
    expect(rulesForGoods).toMatchObject({ severity: 'warning' });
    expect(rulesForGoods?.message).toMatch(/Pipe shall have end caps.*and 2 more/);
    expect(codes.has('SCAN_SOURCE')).toBe(true);
    expect(codes.has('MISSING_QTY')).toBe(true);
    expect(codes.has('UNMATCHED_LINE')).toBe(true);
    expect(codes.has('DUPLICATE_LINE')).toBe(true);
    expect(codes.has('ITEM_INACTIVE')).toBe(true);
    expect(codes.has('LOW_SKU_CONFIDENCE')).toBe(true);
    expect(codes.has('STALE_COST_ALERT')).toBe(true);
    expect(codes.has('INSUFFICIENT_STOCK')).toBe(true);
    expect(classifySubmission(allEx).canSubmit).toBe(false);
  });

  it('covers remaining unit, rule-sorting, cost, and date branches for 100% branch coverage', () => {
    // baseUom missing from conversions -> auto-added sellable base; no sellable unit configured
    const autoBase: ItemPricingData = {
      ...boltItem,
      baseUom: 'EA',
      conversions: [{ uom: 'BX', factor: '12', sellable: false }],
    };
    expect(convertUnits(autoBase, '5', 'EA').sellUom).toBe('EA');

    const noSellable: ItemPricingData = {
      ...boltItem,
      baseUom: 'EA',
      conversions: [{ uom: 'EA', factor: '1', sellable: false }],
    };
    const noSellRes = convertUnits(noSellable, '2', 'EA');
    expect(noSellRes.sellUom).toBe('EA');

    // Rule sorting tiebreakers: priority, specificity, createdAt, effectiveFrom/To, invalid uom in rule
    const item: ItemPricingData = {
      ...boltItem,
      conversions: [
        { uom: 'EA', factor: '1', sellable: true },
        { uom: 'BX', factor: '12', sellable: true },
      ],
      listPrice: '10.00',
      standardCost: '5.00',
    };
    const multiRules: PriceRuleInput[] = [
      {
        id: 'R-FUTURE',
        customerId: 'c1',
        catalogItemId: item.catalogItemId,
        categoryCode: null,
        ruleType: 'FIXED_PRICE',
        rulePayload: { unit_price: '1.00', uom: 'EA' },
        priority: 1,
        effectiveFrom: '2099-01-01',
        effectiveTo: null,
        source: 'ADMIN',
      },
      {
        id: 'R-BAD-UOM',
        customerId: 'c1',
        catalogItemId: item.catalogItemId,
        categoryCode: null,
        ruleType: 'FIXED_PRICE',
        rulePayload: { unit_price: '2.00', uom: 'PALLET' },
        priority: 5,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
      },
      {
        id: 'R-OLD',
        customerId: 'c1',
        catalogItemId: null,
        categoryCode: null,
        ruleType: 'PCT_OFF_LIST',
        rulePayload: { pct: '10' },
        priority: 10,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'R-NEW',
        customerId: 'c1',
        catalogItemId: null,
        categoryCode: null,
        ruleType: 'PCT_OFF_LIST',
        rulePayload: { pct: '20' },
        priority: 10,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
        createdAt: '2026-06-01T00:00:00Z',
      },
      {
        id: 'R-TENANT-CAT',
        customerId: null,
        catalogItemId: null,
        categoryCode: 'fasteners',
        ruleType: 'COST_PLUS_PCT',
        rulePayload: { pct: '50', cost_basis: 'standard' },
        priority: 10,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
      },
      {
        id: 'R-TENANT-ALL',
        customerId: null,
        catalogItemId: null,
        categoryCode: null,
        ruleType: 'PCT_OFF_LIST',
        rulePayload: { pct: '5' },
        priority: 10,
        effectiveFrom: null,
        effectiveTo: null,
        source: 'ADMIN',
      },
    ];
    // Newer customer-wide rule wins over older at same priority & specificity; bad UOM skipped
    const rCust = resolvePrice(item, { id: 'c1', priceLevel: null }, '1', 'EA', null, multiRules, '2026-12-16');
    expect(rCust.unitPrice).toBe('8.000000');

    // Tenant specificity: category beats all-items at equal priority
    const rTenant = resolvePrice(item, null, '1', 'EA', null, multiRules, '2026-12-16');
    expect(rTenant.unitPrice).toBe('7.500000');

    // Invalid QTY_BREAK uom returns null -> falls back to catalog base; break below min_qty falls back
    const qbFallback = resolvePrice(
      item,
      null,
      '1',
      'EA',
      {
        at: '2026-12-16T00:00:00Z',
        live: true,
        items: { 'ERP-BOLT-1': { erpItemId: 'ERP-BOLT-1', unitCost: '4.00', isActive: true, validUoms: ['EA'] } },
      },
      [
        {
          id: 'R-QB-BAD',
          customerId: null,
          catalogItemId: item.catalogItemId,
          categoryCode: null,
          ruleType: 'QTY_BREAK',
          rulePayload: { uom: 'EA', breaks: [{ min_qty: '100', unit_price: '1.00' }] },
          priority: 1,
          effectiveFrom: null,
          effectiveTo: null,
          source: 'ERP_IMPORT',
        },
      ],
      '2026-12-16',
    );
    expect(qbFallback.priceSource).toBe('CATALOG_BASE');
    expect(qbFallback.costSource).toBe('ERP_LIVE');

    // Live cost with invalid priceUom falls back to standardCost
    const badLiveUom = resolvePrice(
      item,
      null,
      '1',
      'EA',
      {
        at: '2026-12-16T00:00:00Z',
        live: false,
        items: { 'ERP-BOLT-1': { erpItemId: 'ERP-BOLT-1', unitCost: '4.00', priceUom: 'ZZZ', isActive: true, validUoms: ['EA'] } },
      },
      [],
      '2026-12-16',
    );
    expect(badLiveUom.costSource).toBe('STANDARD_COST');

    // Invalid date in stale cost check + requireDueDate only
    const l1: PricedLine = {
      lineNo: 1,
      catalogItemId: item.catalogItemId,
      requestedQty: '1',
      requestedUom: 'EA',
      qty: '1',
      uom: 'EA',
      conversionFactor: '1.000000',
      baseQty: '1.0000',
      unitPrice: '0.000000',
      priceSource: 'MANUAL',
      priceSourceRef: null,
      priceExplanation: 'zero',
      unitCost: null,
      costSource: null,
      extendedPrice: '0.00',
      margin: null,
      isFreight: false,
    };
    const exDue = evaluateRules({
      quote: computeTotals([l1], null),
      lineContexts: [
        {
          line: l1,
          item: { ...item, categoryCode: 'copper', costUpdatedAt: 'not-a-date' },
          matchConfidence: null,
          conflicts: [],
          suggestionCount: 0,
          matchReason: null,
          sourceVia: null,
          customerAvgQty: null,
          customerOrderCount: 0,
          unitExceptions: [],
          priceExceptions: [],
        },
      ],
      customer: { id: 'c1', creditLimit: null, openBalance: null, creditHold: true },
      header: { shipTo: 'WH1', requestedDate: null },
      live: null,
      thresholds: { ...defaultThresholds, requireShipTo: false, requireDueDate: true },
      todayIso: '2026-12-16',
    });
    expect(exDue.some((e) => e.code === 'CRITICAL_CREDIT_HOLD')).toBe(true);
    expect(exDue.some((e) => e.code === 'MISSING_REQUIRED_FIELDS')).toBe(true);
  });
});

describe('packages/pricing — property tests (fast-check)', () => {
  it('delivered base qty is always >= requested base qty', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10000 }), fc.integer({ min: 2, max: 200 }), (qty, pack) => {
        const item: ItemPricingData = {
          ...boltItem,
          conversions: [
            { uom: 'EA', factor: '1', sellable: false },
            { uom: 'BX', factor: String(pack), sellable: true },
          ],
        };
        const res = convertUnits(item, String(qty), 'EA');
        expect(dec(res.deliveredBaseQty).gte(dec(qty))).toBe(true);
      }),
    );
  });

  it('totals always equal sum of non-freight lines + freight and money fields are strings', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            qty: fc.integer({ min: 1, max: 500 }),
            price: fc.integer({ min: 1, max: 10000 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        (rows) => {
          const lines: PricedLine[] = rows.map((r, i) => {
            const unitPrice = (r.price / 100).toFixed(6);
            const calc = computeLine(String(r.qty), unitPrice, null);
            return {
              lineNo: i + 1,
              catalogItemId: boltItem.catalogItemId,
              requestedQty: String(r.qty),
              requestedUom: 'EA',
              qty: String(r.qty),
              uom: 'EA',
              conversionFactor: '1.000000',
              baseQty: `${r.qty}.0000`,
              unitPrice,
              priceSource: 'CATALOG_BASE',
              priceSourceRef: null,
              priceExplanation: 'test',
              unitCost: null,
              costSource: null,
              extendedPrice: calc.extendedPrice,
              margin: calc.margin,
              isFreight: false,
            };
          });
          const quote = computeTotals(lines, { mode: 'flat', value: '15.00', label: 'Freight' });
          const expectedSum = lines.reduce((acc, l) => acc.plus(dec(l.extendedPrice)), dec(0));
          expect(typeof quote.subtotal).toBe('string');
          expect(typeof quote.total).toBe('string');
          expect(quote.subtotal).toBe(expectedSum.toFixed(2));
          expect(quote.total).toBe(expectedSum.plus(dec('15.00')).toFixed(2));
        },
      ),
    );
  });
});

describe('price levels read from the ERP', () => {
  const customer = { id: 'c1', priceLevel: 'Contractor' };
  const rule = (id: string, rulePayload: Record<string, unknown>, extra: Partial<PriceRuleInput> = {}): PriceRuleInput => ({
    id,
    customerId: null,
    catalogItemId: null,
    categoryCode: null,
    ruleType: 'PRICE_LEVEL',
    rulePayload,
    priority: 100,
    effectiveFrom: null,
    effectiveTo: null,
    source: 'ERP_IMPORT',
    ...extra,
  });
  const itemPrice = rule('item', { level: 'Contractor', unit_price: '1.10' }, { catalogItemId: boltItem.catalogItemId });
  const percent = rule('pct', { level: 'Contractor', pct: '-10' });
  const everyone = rule('all', { pct: '50' }, { ruleType: 'PCT_OFF_LIST', source: 'ADMIN', priority: 1 });
  const price = (rules: PriceRuleInput[], who: typeof customer | null = customer) =>
    resolvePrice(boltItem, who, '2', 'BX', null, rules, '2026-12-16').unitPrice;

  it('takes the price for the item before the percentage, and both before the discount for everyone', () => {
    expect(price([everyone, percent, itemPrice])).toBe('13.200000');
    expect(price([everyone, percent])).toBe('16.200000');
  });

  it('takes the level\'s price for a category before its price for everything', () => {
    const here = { source: 'ADMIN' as const };
    const all = rule('level', { level: 'Contractor', pct: '-10' }, here);
    const bolts = rule('category', { level: 'Contractor', pct: '-20' }, { ...here, categoryCode: boltItem.categoryCode });
    expect(price([all, bolts])).toBe('14.400000');
    expect(price([all, rule('other', { level: 'Contractor', pct: '-20' }, { ...here, categoryCode: 'ANOTHER' })])).toBe('16.200000');
  });

  it('gives a level only to its own customers', () => {
    expect(price([percent, itemPrice], { id: 'c2', priceLevel: 'Retail' })).toBe('18.000000');
    expect(price([percent, itemPrice], null)).toBe('18.000000');
    expect(price([rule('x', { level: 'Contractor', unit_price: '0.01' }, { catalogItemId: 'another-item' })])).toBe('18.000000');
  });

  it('lets a price agreed with the customer in the app win', () => {
    const agreed = rule('own', { unit_price: '1.00', uom: 'EA' }, { ruleType: 'FIXED_PRICE', customerId: 'c1', source: 'ADMIN' });
    expect(price([itemPrice, agreed])).toBe('12.000000');
  });
});

describe('prices that are not prices, and whose price wins', () => {
  const item: ItemPricingData = { ...boltItem, conversions: [{ uom: 'EA', factor: '1', sellable: true }], listPrice: '10', standardCost: '8' };
  const live = (over: object): LiveCommercialSnapshot => ({
    at: '2026-12-16T00:00:00Z',
    live: true,
    items: { 'ERP-BOLT-1': { erpItemId: 'ERP-BOLT-1', priceUom: 'EA', isActive: true, validUoms: ['EA'], ...over } },
  });
  const rule = (over: Partial<PriceRuleInput>): PriceRuleInput => ({
    id: 'R', customerId: 'c1', catalogItemId: item.catalogItemId, categoryCode: null, ruleType: 'FIXED_PRICE',
    rulePayload: { unit_price: '7.50', uom: 'EA' }, priority: 1, effectiveFrom: null, effectiveTo: null, source: 'FILE_IMPORT', ...over,
  });
  const price = (l: LiveCommercialSnapshot | null, rules: PriceRuleInput[] = [], it = item) =>
    resolvePrice(it, { id: 'c1', priceLevel: null }, '1', 'EA', l, rules, '2026-12-16');

  it('takes a price of zero in the ERP or the catalog as no price', () => {
    expect(price(live({ unitPrice: '0.00' })).unitPrice).toBe('10.000000');
    const none = price(live({ unitPrice: '0' }), [], { ...item, listPrice: '0' });
    expect(none.exceptions.map((e) => e.code)).toContain('NO_PRICE');
  });

  it('puts what was agreed with a customer before the ERP’s standard price, but not before its contract price', () => {
    expect(price(live({ unitPrice: '11', priceKind: 'standard' }), [rule({})]).unitPrice).toBe('7.500000');
    expect(price(live({ unitPrice: '9', priceKind: 'contract' }), [rule({})]).unitPrice).toBe('9.000000');
    // A percentage is taken off the ERP's own list price, which is newer than the saved one.
    expect(price(live({ unitPrice: '12', priceKind: 'standard' }), [rule({ ruleType: 'PCT_OFF_LIST', rulePayload: { pct: '50' } })]).unitPrice).toBe('6.000000');
    expect(price(live({ unitPrice: '11', priceKind: 'standard' }))).toMatchObject({ unitPrice: '11.000000', priceSource: 'ERP_CONTRACT' });
    expect(price(null, [rule({ customerId: null })]).unitPrice).toBe('7.500000');
  });

  it.each([['0', '5'], ['-3', '5'], ['10', '0'], ['10', '-2']])('stops a line priced at %s for %s pieces', (unitPrice, qty) => {
    const calc = computeLine(qty, unitPrice, '8');
    const line: PricedLine = {
      lineNo: 1, catalogItemId: item.catalogItemId, requestedQty: qty, requestedUom: 'EA', qty, uom: 'EA', conversionFactor: '1', baseQty: qty,
      unitPrice, priceSource: 'MANUAL', priceSourceRef: null, priceExplanation: '', unitCost: '8', costSource: null, ...calc, isFreight: false,
    };
    const found = evaluateRules({
      quote: computeTotals([line], null),
      lineContexts: [{ line, item, matchConfidence: 1, conflicts: [], suggestionCount: 0, matchReason: null, sourceVia: 'table', customerAvgQty: null, customerOrderCount: 0, unitExceptions: [], priceExceptions: [] }],
      customer: { id: 'c1', creditLimit: null, openBalance: null, creditHold: false },
      header: { shipTo: null, requestedDate: null }, live: null, thresholds: { ...defaultThresholds, marginFloor: '0.1' }, todayIso: '2026-12-16',
    });
    expect(classifySubmission(found).canSubmit).toBe(false);
  });
});

describe('prices the ERP did not confirm', () => {
  const check = (live: LiveCommercialSnapshot | null) =>
    evaluateRules({
      quote: computeTotals([], null),
      lineContexts: [],
      customer: null,
      header: { shipTo: null, requestedDate: null },
      live,
      thresholds: defaultThresholds,
      todayIso: '2026-12-16',
    }).filter((e) => e.code === 'PRICES_NOT_LIVE');

  it('warns when a connected ERP gave no answer, and only notes it where there is none', () => {
    const at = '2026-12-16T00:00:00Z';
    expect(check({ at, live: false, unchecked: true, items: {} })).toEqual([expect.objectContaining({ severity: 'warning' })]);
    expect(check({ at, live: false, items: {} })).toEqual([expect.objectContaining({ severity: 'info' })]);
    expect(check(null)).toEqual([expect.objectContaining({ severity: 'info' })]);
  });
});

describe('unit words of a buyer', () => {
  const units = [['PR', '2'], ['DZ', '12'], ['RL', '500'], ['BX', '100']].map(([uom, factor]) => ({ uom: uom!, factor: factor!, sellable: true }));
  const item = { ...boltItem, conversions: units };
  it.each([['boxes', '100'], ['Pairs', '2'], ['dozen', '12'], ['roll', '500'], ['rolls.', '500'], ['pieces', '1']])('knows %s', (word, factor) => {
    const res = convertUnits(item, '1', word);
    expect(res.exceptions).toEqual([]);
    expect(Number(res.conversionFactor)).toBe(Number(factor));
  });

  it('takes the item’s own unit of that name first, and still asks about a unit the item does not have', () => {
    const own = { ...item, conversions: [...units, { uom: 'ROLL', factor: '250', sellable: true }] };
    expect(Number(convertUnits(own, '1', 'roll').conversionFactor)).toBe(250);
    expect(convertUnits(item, '1', 'drum').exceptions).toEqual([expect.objectContaining({ code: 'UOM_UNKNOWN' })]);
    expect(convertUnits(item, '1', 'M').exceptions).toEqual([expect.objectContaining({ code: 'UOM_AMBIGUOUS' })]);
    expect(convertUnits(item, '1', 'case').exceptions).toEqual([expect.objectContaining({ code: 'UOM_UNKNOWN' })]);
  });
});

describe('what a bare number and an unread file mean', () => {
  it('asks for the unit when the item is sold by the hundred or thousand', () => {
    for (const uom of ['C', 'M']) {
      const res = convertUnits({ ...boltItem, baseUom: uom, conversions: [{ uom, factor: '1', sellable: true }] }, '500', null);
      expect(res.exceptions).toMatchObject([{ code: 'UOM_AMBIGUOUS', severity: 'critical', message: expect.stringContaining('500') }]);
    }
  });

  it('stops a quote while a file nobody read may hold more items', () => {
    const gate = classifySubmission([{ code: 'FILE_NOT_READ', severity: 'critical', message: 'x' }]);
    expect(gate).toMatchObject({ canSubmit: false, blockingCodes: ['FILE_NOT_READ'] });
  });

  it('passes on what the ERP could not price', () => {
    const live = { at: '2026-12-01T00:00:00Z', live: true, priceNote: 'The price list is in EUR', items: {} };
    const out = evaluateRules({
      quote: { lines: [], subtotal: '0', freightAmount: '0', total: '0', blendedMargin: null } as never,
      lineContexts: [],
      customer: null,
      header: { shipTo: null, requestedDate: null },
      live,
      thresholds: { approvalTotal: null } as never,
    } as never);
    expect(out).toContainEqual(expect.objectContaining({ code: 'PRICES_NOT_LIVE', severity: 'warning', message: 'The price list is in EUR' }));
  });
});


describe('units a catalog names in words', () => {
  const sold = (baseUom: string, ...more: Array<[string, string]>) => ({
    ...boltItem,
    baseUom,
    conversions: [{ uom: baseUom, factor: '1', sellable: true }, ...more.map(([uom, factor]) => ({ uom, factor, sellable: true }))],
  });

  it.each([
    ['EACH', 'ea'], ['PCS', 'EA'], ['PCS', 'each'], ['BOX', 'bx'], ['FOOT', 'ft'], ['FEET', 'LF'], ['ROLL', 'rl'], ['HUNDRED', 'C'], ['PER 100', 'c'], ['CPC', 'hundred'], ['MPC', 'M'],
  ])('reads a catalog unit %s as the buyer’s %s', (own, asked) => {
    const item = sold(own);
    expect(convertUnits(item, '5', asked, { ea: 'EA', each: 'EA', lf: 'FT', box: 'BX' })).toMatchObject({ sellQty: '5', sellUom: own, exceptions: [] });
    expect(getUomFactor(item, asked)?.toFixed()).toBe('1');
  });

  it('finds the second unit of an item by its meaning too', () => {
    expect(convertUnits(sold('EACH', ['BOX', '50']), '2', 'bx')).toMatchObject({ sellUom: 'BOX', baseQty: '100.0000' });
  });

  it.each(['HUNDRED', 'PER 100', 'CPC', 'THOUSAND', 'PER 1000'])('asks what a bare number means for something priced per %s', (own) => {
    expect(convertUnits(sold(own), '500', null).exceptions).toEqual([expect.objectContaining({ code: 'UOM_AMBIGUOUS', severity: 'critical' })]);
  });

  it('uses the unit of the item before the usual meaning of the word', () => {
    expect(convertUnits(sold('EA', ['BOX', '25'], ['BX', '100']), '1', 'box', { box: 'BX' })).toMatchObject({ sellUom: 'BOX', baseQty: '25.0000' });
  });
});
