import { describe, expect, it } from 'vitest';
import { calculate, KnownNumbers } from './numbers.js';

const known = (...values: unknown[]) => {
  const k = new KnownNumbers();
  for (const v of values) k.add(v);
  return k;
};

describe('numbers in an answer', () => {
  it('lets through what was looked up, also when it is rounded', () => {
    const k = known({ total: '1234.56', share: 0.2537, rows: [1, 2, 3], stock: 658722.08 });
    expect(k.unknownIn('There are 3 quotes for $1,234.56, or about $1,235. That is 25% (25.4%) of $658.7K.')).toEqual([]);
  });

  it('names what was made up or copied wrong', () => {
    const k = known({ total: '1234.56', rows: [1, 2, 3] });
    expect(k.unknownIn('There are 4 quotes for $1,243.56, 12% more.')).toEqual(['4', '$1,243.56', '12%']);
  });

  it('does not take a whole number for a rounded one when the record is whole', () => {
    expect(known({ days: 41 }).unknownIn('It is 40 days late.')).toEqual(['40']);
  });

  it('knows names with digits and dates, but not other names', () => {
    const k = known({ number: 'Q-2026-000012', sku: 'HCS-050-175-G8Y', due: '2026-11-03' });
    expect(k.unknownIn('Q-2026-000012 has HCS-050-175-G8Y and was due on Nov 3, 2026 (2026-11-03).')).toEqual([]);
    expect(k.unknownIn('See Q-2026-000099.').length).toBeGreaterThan(0);
  });

  it('ignores the numbering of a list', () => {
    expect(known({ a: 'x' }).unknownIn('1. Call them\n2. Write to them')).toEqual([]);
  });
});

describe('calculate', () => {
  it('follows the order of operations', () => {
    expect(calculate('($1,200 - 200) * 0.9 / 3 + -5')).toBe(295);
  });
  it('refuses anything that is not a sum', () => {
    for (const bad of ['1 / 0', 'process.exit()', '2 +', '(1', '', '1 2', '2 ** 3']) expect(calculate(bad)).toBeNull();
  });
});
