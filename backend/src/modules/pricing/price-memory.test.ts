import { describe, expect, it } from 'vitest';
import { type PastPrice, remember } from './price-memory.js';

const now = new Date('2026-12-01');
const past = (customerId: string, perBase: string, daysAgo: number, outcome: string | null = null): PastPrice => ({
  catalogItemId: 'bolt',
  customerId,
  perBase,
  outcome,
  quoteNumber: `Q-${customerId}-${daysAgo}`,
  sentAt: new Date(now.getTime() - daysAgo * 86_400_000),
});

describe('price memory', () => {
  it('shows this customer their latest price', () => {
    const m = remember([past('a', '1.00', 40, 'won'), past('a', '1.20', 10)], 'bolt', 'a', now);
    expect(m.last).toMatchObject({ perBase: '1.20', won: false });
  });

  it('takes the middle of each other customer’s latest price', () => {
    const m = remember([past('b', '1.00', 5), past('b', '9.00', 50), past('c', '2.00', 5), past('d', '3.00', 5), past('a', '8.00', 1)], 'bolt', 'a', now);
    expect(m.peers).toEqual({ perBase: '2', customers: 3 });
  });

  it('says nothing about a going rate from two customers, old quotes or lost ones', () => {
    const rows = [past('b', '1', 5), past('c', '2', 5), past('d', '3', 400), past('e', '4', 5, 'lost')];
    expect(remember(rows, 'bolt', 'a', now).peers).toBeNull();
  });
});
