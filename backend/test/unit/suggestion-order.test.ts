import { describe, expect, it } from 'vitest';
import { inOrder } from '../../src/modules/catalog/order.js';

const items = ['a', 'b', 'c'].map((catalogItemId) => ({ catalogItemId }));
const order = (likeness: number[], places: Array<[string, number]>) => inOrder(items, likeness, new Map(places)).map((i) => i.catalogItemId).join('');

describe('the order of suggestions', () => {
  it('goes by both models', () => {
    expect(order([1, 2, 3], [['b', 1], ['c', 2], ['a', 3]])).toBe('bca');
    expect(order([1, 3, 2], [['b', 1], ['c', 2], ['a', 3]])).toBe('bca');
  });

  it('goes by the one that can say something', () => {
    expect(order([1, 2, 3], [])).toBe('cba');
    expect(order([5, 5, 5], [['c', 7], ['a', 9]])).toBe('cab');
  });
});
