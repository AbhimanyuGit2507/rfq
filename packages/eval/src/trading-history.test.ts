import { describe, expect, it } from 'vitest';
import { dummyDistributor } from './dummy-distributor.js';
import { tradingHistory } from './trading-history.js';

describe('the made-up trading history', () => {
  const d = dummyDistributor({ items: 600, customers: 60 });
  const h = tradingHistory(d, { today: '2026-12-15' });

  it('is the same every time and names every document once', () => {
    expect(tradingHistory(d, { today: '2026-12-15' })).toEqual(h);
    expect(new Set(h.documents.map((x) => x.id)).size).toBe(h.documents.length);
    expect(h.documents.length).toBeGreaterThan(1_000);
  });

  it('trades only in items, customers and suppliers that exist, and never in the future', () => {
    const skus = new Set(d.items.map((i) => i.sku));
    const parties = new Set([...d.customers.map((c) => c.number), ...h.vendors.map((v) => v.number)]);
    expect(h.documents.filter((x) => !parties.has(x.party) || x.lines.some((l) => !skus.has(l.sku)) || x.date > h.today)).toEqual([]);
  });

  it('plants every kind of mistake, and puts lookalikes beside them', () => {
    expect([...new Set(h.planted.map((p) => p.kind))].sort()).toEqual([
      'BILL_OVER_PRICE', 'BILL_OVER_QTY', 'BILL_TWICE', 'COST_UP', 'CUSTOMER_QUIET', 'DEAD_STOCK', 'DELIVERED_NOT_BILLED', 'LATE_ORDER', 'OVERDUE', 'SOLD_BELOW_COST',
    ]);
    expect(h.lookalikes.length).toBeGreaterThan(12);
    const said = new Set(h.planted.map((p) => p.about));
    expect(h.lookalikes.filter((l) => said.has(l.about))).toEqual([]);
  });
});
