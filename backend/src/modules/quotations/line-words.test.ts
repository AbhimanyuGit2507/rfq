import { expect, it } from 'vitest';
import { asItemName, differsFromRequest } from './line-words.js';

it('names an item without its list number and quantity', () => {
  expect(asItemName('3) 40 EA special bracket', '40', 'EA')).toBe('special bracket');
  expect(asItemName('- 1,200 pcs of bronze shim', '1200', 'EA')).toBe('bronze shim');
  expect(asItemName('1/2-13 x 2 hex bolt', '100', 'EA')).toBe('1/2-13 x 2 hex bolt');
  expect(asItemName('40 grit belt', '10', 'EA')).toBe('40 grit belt');
  expect(asItemName('40 grit belt', '40', 'EA')).toBe('40 grit belt');
  expect(asItemName('12. ', '1', 'EA')).toBe('12.');
  expect(asItemName(null, null, null)).toBeNull();
});

it('says only where the item is another one than asked for', () => {
  const e = (state: string, requested: string | null, item: string | null) => ({ attribute: 'material', state, requested, item, reliability: 'high' });
  expect(differsFromRequest({ catalog_item_id: 'i', match_evidence: [e('conflict', 'stainless_304', 'stainless_316'), e('not_stated', null, 'zinc')] })).toBe(
    'Not exactly what you asked for: material stainless 316, and you asked for stainless 304.',
  );
  expect(differsFromRequest({ catalog_item_id: 'i', match_evidence: [e('match', 'a', 'a')] })).toBeNull();
  expect(differsFromRequest({ catalog_item_id: null, match_evidence: null })).toBeNull();
});
