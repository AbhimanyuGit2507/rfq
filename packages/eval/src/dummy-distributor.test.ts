import { describe, expect, it } from 'vitest';
import { dummyDistributor, expectedPrice } from './dummy-distributor.js';

describe('the dummy distributor', () => {
  const d = dummyDistributor();

  it('is the size it says, the same every time, and names every item once', () => {
    expect([d.items.length, d.customers.length, d.requests.length]).toEqual([5_000, 200, 60]);
    expect(dummyDistributor()).toEqual(d);
    for (const all of [d.items.map((i) => i.sku), d.items.map((i) => i.name), d.customers.map((c) => c.name)]) expect(new Set(all).size).toBe(all.length);
  });

  it('asks only for items that are sold, from people who are on file', () => {
    const sold = new Set(d.items.filter((i) => i.active).map((i) => i.sku));
    const lines = d.requests.flatMap((r) => r.lines);
    expect(lines.filter((l) => l.sku && !sold.has(l.sku))).toEqual([]);
    expect(lines.filter((l) => l.sku === null).length).toBeGreaterThan(20);
    for (const r of d.requests) expect(d.customers.find((c) => c.number === r.customer)!.contacts.map((c) => c.email)).toContain(r.from);
  });

  it('prices by the narrowest rule, then by the quantity reached', () => {
    const item = { ...d.items[0]!, listPrice: '1.00', category: 'Fasteners', sku: 'X' };
    const buyer = (priceList: string | null) => ({ ...d.customers[0]!, priceList });
    expect(expectedPrice(d, buyer(null), item, 1)).toBe(1);
    expect([99, 100, 500, 1_000].map((q) => expectedPrice(d, buyer('Volume'), item, q))).toEqual([1, 0.95, 0.88, 0.82]);
    const own = { ...d, priceLists: { P: [{ minQty: 1, percentOff: 50 }, { sku: 'X', minQty: 1, fixed: '0.90' }] } };
    expect(expectedPrice(own, buyer('P'), item, 10)).toBe(0.9);
  });
});
