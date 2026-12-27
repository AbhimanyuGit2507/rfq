import { describe, expect, it } from 'vitest';
import { daysText, readDays } from './format';

describe('follow-up days', () => {
  it('are read from commas, spaces or words, in order and once each', () => {
    expect(readDays('3, 7, 14')).toEqual([3, 7, 14]);
    expect(readDays('14 and 7; 3 3')).toEqual([3, 7, 14]);
    expect(readDays('  ')).toEqual([]);
  });
  it.each(['0', '3.5', 'a week', '91', '1 2 3 4 5 6', '-3'])('refuse %s', (text) => expect(readDays(text)).toBeNull());
  it('are said as a sentence', () => {
    expect(daysText([3, 7, 14])).toBe('3, 7, and 14 business days after the quote is sent');
    expect(daysText([1])).toBe('1 business day after the quote is sent');
  });
});
