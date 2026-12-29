import { describe, expect, it } from 'vitest';
import { scoreCases, scoreLine } from './score.js';

const actual = (chosenSku: string | null, suggestedSkus: string[] = []) => ({ chosenSku, suggestedSkus, reason: null });

describe('scoring', () => {
  it('counts any item on a line that needed a question as a wrong match', () => {
    expect(scoreLine({ text: '', expect: 'choose' }, actual('A'))).toBe('wrong_match');
    expect(scoreLine({ text: '', expect: 'none' }, actual('A'))).toBe('wrong_match');
    expect(scoreLine({ text: '', expect: 'B' }, actual('A'))).toBe('wrong_match');
  });
  it('accepts the usual item on an open line, without counting that line as a clear one', () => {
    const line = { text: 'S/S hex nut 1/4-20', expect: 'choose', accepts: '18-8' };
    expect([scoreLine(line, actual('18-8')), scoreLine(line, actual(null)), scoreLine(line, actual('316'))]).toEqual(['right_match', 'right_abstain', 'wrong_match']);
    const r = scoreCases([{ case: { id: 'c', via: 'body', content: '', lines: [line, { text: '2', expect: 'A' }] }, actual: [actual('18-8'), actual(null)] }]);
    expect(r).toMatchObject({ matchPrecision: 1, matchCoverage: 0 });
  });
  it('separates a missed match from a lost line', () => {
    expect(scoreLine({ text: '', expect: 'A' }, actual(null))).toBe('missed_match');
    expect(scoreLine({ text: '', expect: 'A' }, undefined)).toBe('lost_line');
  });
  it('reports a quantity that is not the one asked for', () => {
    const c = { id: 'c', via: 'body' as const, content: '', lines: [{ text: '1', expect: 'A', qty: 5 }, { text: '2', expect: 'B', qty: 5 }, { text: '3', expect: 'C' }] };
    const r = scoreCases([{ case: c, actual: [{ ...actual('A'), qty: 5 }, { ...actual('B'), qty: null }, { ...actual('C'), qty: 9 }] }]);
    expect(r.wrongQty).toBe(1);
    expect(r.failures).toMatchObject([{ text: '2', outcome: 'wrong_qty' }]);
  });
  it('reports precision, coverage and whether the right item was offered', () => {
    const r = scoreCases([
      {
        case: {
          id: 'c',
          via: 'body',
          content: '',
          lines: [
            { text: '1', expect: 'A' },
            { text: '2', expect: 'B' },
            { text: '3', expect: 'choose', offers: ['C'] },
            { text: '4', expect: 'none' },
          ],
        },
        actual: [actual('A'), actual('X'), actual(null, ['D']), actual(null)],
      },
    ]);
    expect(r).toMatchObject({ matchPrecision: 0.5, matchCoverage: 0.5, suggestionRecall: 0 });
    expect(r.failures.map((f) => f.outcome)).toEqual(['wrong_match', 'not_suggested']);
  });

  it('tells how often the right item was the first suggestion', () => {
    const lines = [{ text: 'a', expect: 'A' }, { text: 'b', expect: 'B' }, { text: 'c', expect: 'choose', offers: ['C'] }];
    const r = scoreCases([{ case: { id: 'x', via: 'body', content: '', lines }, actual: [actual(null, ['A', 'B']), actual(null, ['A', 'B']), actual(null, ['C'])] }]);
    expect(r).toMatchObject({ suggestionRecall: 1, firstSuggestion: 0.5 });
  });

  it('counts a line the buyer never asked for', () => {
    const r = scoreCases([
      {
        case: { id: 'x', via: 'body', content: '', lines: [{ text: 'a', expect: 'none' }] },
        actual: [
          { chosenSku: null, suggestedSkus: [], reason: null },
          { chosenSku: null, suggestedSkus: [], reason: 'Ship to' },
        ],
      },
    ]);
    expect(r.outcomes.extra_line).toBe(1);
    expect(r.failures[0]!.outcome).toBe('extra_line');
  });
});
