import { expect, it } from 'vitest';
import { priceValidity } from './followups.service.js';

it('does not call prices good that have run out', () => {
  expect(priceValidity('2027-01-10', '2027-01-10')).toBe(', and its prices are good until January 10, 2027.');
  expect(priceValidity('2027-01-10', '2027-01-11')).toMatch(/were good until January 10, 2027\. .*current prices/);
  expect(priceValidity(null)).toBe('.');
});
