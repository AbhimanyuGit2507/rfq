import { describe, expect, it } from 'vitest';
import { searchState } from './KnowledgePage';

describe('how far the search by meaning is', () => {
  it('says what is ready and what follows', () => {
    expect(searchState({ items: 0, read: 0 })).toContain('no items yet');
    expect(searchState({ items: 1200, read: 1200 })).toBe('All 1,200 items can be found by meaning.');
    expect(searchState({ items: 1200, read: 300 })).toContain('300 of 1,200 items');
  });
});
