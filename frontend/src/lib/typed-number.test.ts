import { describe, expect, it } from 'vitest';
import { typedNumber } from './typed-number';

describe('a number somebody types', () => {
  it('may have commas between thousands', () => {
    expect(typedNumber('1,250')).toBe('1250');
    expect(typedNumber(' 1,234,567.89 ')).toBe('1234567.89');
    expect(typedNumber('0.0375')).toBe('0.0375');
    expect(typedNumber('.5')).toBe('0.5');
  });

  it('is refused where a comma would make it a hundred times as much', () => {
    for (const typed of ['12,50', '1,5', '1,25,0', ',5', '1.234,50', '0,125']) expect(typedNumber(typed), typed).toBeNull();
  });

  it('is refused when it is something else', () => {
    for (const typed of ['', '-1', '1e5', '1.2.3', 'abc', '5 EA', '1 250']) expect(typedNumber(typed), typed).toBeNull();
  });
});
