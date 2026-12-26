import { describe, expect, it } from 'vitest';
import { limitProblem, limitsOf, MONEY_KINDS, MONEY_WORDS, type MoneyLimits, whatChanged } from './money.js';

describe('limits of the exception reports', () => {
  it('starts every report switched on, with limits that are themselves allowed', () => {
    for (const kind of MONEY_KINDS) {
      const l = limitsOf(kind, {});
      expect(l.on).toBe(true);
      expect(limitProblem(kind, l)).toBeNull();
    }
    expect(limitsOf('DEAD_STOCK', {})).toEqual({ on: true, amount: 100, value: 12 });
    expect(limitsOf('BILL_TWICE', {})).toEqual({ on: true, amount: 0, value: null });
  });

  it('keeps only what differs from the standard, so a better standard reaches everyone who never chose', () => {
    expect(whatChanged('DEAD_STOCK', { on: true, amount: 100, value: 12 })).toBeNull();
    expect(whatChanged('DEAD_STOCK', { on: true, amount: 500, value: 12 })).toEqual({ amount: 500 });
    expect(whatChanged('OVERDUE', { on: false, amount: 1, value: 30 })).toEqual({ on: false, value: 30 });
    expect(limitsOf('OVERDUE', { OVERDUE: { value: 30 }, DEAD_STOCK: { amount: 5 } })).toEqual({ on: true, amount: 1, value: 30 });
  });

  it('refuses what a report cannot work with', () => {
    const l = (more: Partial<MoneyLimits>): MoneyLimits => ({ on: true, amount: 100, value: 12, ...more });
    expect(limitProblem('DEAD_STOCK', l({ amount: -1 }))).toContain('amount');
    expect(limitProblem('DEAD_STOCK', l({ amount: 10_000_001 }))).toContain('amount');
    expect(limitProblem('DEAD_STOCK', l({ value: 25 }))).toBe('Months without sales has to be a whole number from 3 to 24.');
    expect(limitProblem('DEAD_STOCK', l({ value: 6.5 }))).not.toBeNull();
    expect(limitProblem('DEAD_STOCK', l({ value: null }))).not.toBeNull();
    expect(limitProblem('BILL_TWICE', { on: true, amount: 0, value: 3 })).not.toBeNull();
  });

  it('says how a report works with the limits it really uses', () => {
    expect(MONEY_WORDS.DEAD_STOCK.how({ on: true, amount: 500, value: 18 })).toBe('Items on hand worth $500 or more at cost, with no sales in 18 months and no purchases in 90 days.');
    expect(MONEY_WORDS.OVERDUE.how({ on: true, amount: 1, value: 0 })).toBe('Open invoices past their due date, by customer.');
    expect(MONEY_WORDS.OVERDUE.how({ on: true, amount: 250, value: 30 })).toBe('Open invoices more than 30 days past their due date, by customer. Totals under $250 are left out.');
    expect(MONEY_WORDS.LATE_ORDER.how({ on: true, amount: 1, value: 1 })).toContain('more than 1 day past');
    for (const kind of MONEY_KINDS) expect(MONEY_WORDS[kind].how({ ...limitsOf(kind, {}), amount: 7_500 })).toContain('$7,500');
  });
});
