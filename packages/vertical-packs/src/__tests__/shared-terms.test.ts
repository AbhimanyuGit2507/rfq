import { describe, expect, it } from 'vitest';
import { generalWords, problemWithTerm, readTerms, sharedTerms } from '../index.js';

const shared = sharedTerms();

describe('the shared list of trade terms', () => {
  it('has one entry under each name, which is how a company switches it off', () => {
    const keys = shared.map((s) => s.key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    expect(shared.filter((s) => !s.topic || !s.key)).toEqual([]);
  });

  it('has only wordings that can stand for one thing', () => {
    // "26d" and other wordings of an entry are checked against its name.
    const wrong = shared.flatMap((s) => s.wordings.slice(1).map((w) => problemWithTerm([s.wordings[0]!, w])).filter((p) => p !== null));
    expect(wrong).toEqual([]);
  });

  it('has only a few short forms with two meanings, and knows them', () => {
    const terms = readTerms(shared);
    const two = [...new Set(shared.flatMap((s) => s.wordings).filter((w) => terms.meanings(w) > 1).map((w) => generalWords(w).join(' ')))];
    expect(two.sort()).toEqual(['cca', 'nc', 'rtu', 'sds']);
  });

  it('says the same about what buyers really write', () => {
    const terms = readTerms(shared);
    for (const [a, b] of [['zerk', 'grease fitting'], ['garbage bag', 'can liner'], ['shop vac', 'wet dry vacuum'], ['romex', 'nm-b cable'], ['sawzall blade', 'reciprocating saw blade']]) {
      expect(terms.same(a!, b!), `${a} = ${b}`).toBe(true);
    }
    for (const [a, b] of [['hex bolt', 'hex cap screw'], ['caulk', 'sealant'], ['trash can', 'can liner'], ['304 stainless', '316 stainless'], ['detergent', 'soap']]) {
      expect(terms.same(a!, b!), `${a} is not ${b}`).toBe(false);
    }
  });
});
