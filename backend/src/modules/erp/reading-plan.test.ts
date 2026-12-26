import { describe, expect, it } from 'vitest';
import { dueMonths, firstDay, readBackTo, slicesOf } from './reading-plan.js';

const now = new Date('2026-12-15T10:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

describe('what to read next from the ERP', () => {
  it('starts with this month and goes back two years', () => {
    const due = dueMonths({}, now);
    expect(due).toHaveLength(25);
    expect([due[0], due[1], due.at(-1)]).toEqual(['2026-12', '2026-11', '2024-12']);
    expect(firstDay(now)).toBe('2024-12-01');
  });

  it('reads a recent month again after a week and an old one after a month', () => {
    const months = Object.fromEntries(dueMonths({}, now).map((m) => [m, daysAgo(8)]));
    expect(dueMonths(months, now)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09']);
    months['2025-03'] = daysAgo(31);
    expect(dueMonths(months, now)).toContain('2025-03');
  });

  it('counts only an unbroken stretch as read', () => {
    expect(readBackTo({}, now)).toBeNull();
    expect(readBackTo({ '2026-12': daysAgo(1), '2026-11': daysAgo(1), '2026-09': daysAgo(1) }, now)).toBe('2026-11-01');
  });

  it('cuts a month into parts that together are the whole month', () => {
    expect(slicesOf('2026-02', 1)).toEqual([{ from: '2026-02-01', to: '2026-02-28' }]);
    expect(slicesOf('2026-12', 4)).toEqual([
      { from: '2026-12-01', to: '2026-12-08' }, { from: '2026-12-09', to: '2026-12-16' }, { from: '2026-12-17', to: '2026-12-24' }, { from: '2026-12-25', to: '2026-12-31' },
    ]);
  });
});
