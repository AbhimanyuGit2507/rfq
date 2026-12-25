import { compareAttributes, decideFromSearch, decideKnown, type DecisionCandidate, loadDefaultPack, offerRemembered, sayValue } from '../index.js';
import { describe, expect, it } from 'vitest';

const pack = loadDefaultPack('fasteners');
const cand = (buyer: string, item: string): DecisionCandidate => {
  const evidence = compareAttributes(pack.spec, pack.extract(buyer), pack.extract(item));
  return {
    catalogItemId: item,
    score: 1,
    stage: 'RETRIEVAL',
    conflicts: evidence.filter((e) => e.state === 'conflict').map((e) => ({ attribute: e.attribute, requested: e.requested!, item: e.item! })),
    evidence,
  };
};
const run = (buyer: string, items: string[]) => decideFromSearch(items.map((i) => cand(buyer, i)));

describe('decideFromSearch', () => {
  it('matches when exactly one item agrees on everything the buyer wrote', () => {
    const d = run('1/2-13 x 2 304 hex bolt', ['Hex Bolt 1/2-13 x 2 316 SS', 'Hex Bolt 1/2-13 x 2 304 SS', 'Hex Bolt 1/2-13 x 2-1/2 304 SS']);
    expect(d).toMatchObject({ decision: 'matched', chosen: { catalogItemId: 'Hex Bolt 1/2-13 x 2 304 SS' } });
  });

  it('asks when the buyer only said stainless', () => {
    const d = run('1/2-13 x 2 SS hex bolt', ['Hex Bolt 1/2-13 x 2 304 SS']);
    expect(d).toMatchObject({ decision: 'needs_choice', chosen: null });
    expect(d.reason).toBe('Buyer only said stainless, item is stainless 304');
  });

  it('asks when the grade was not given', () => {
    const d = run('1/2-13 x 2 hex bolt', ['Hex Bolt 1/2-13 x 2 Grade 5 Zinc', 'Hex Bolt 1/2-13 x 2 Grade 8 Zinc']);
    expect(d.decision).toBe('needs_choice');
    expect(d.alternatives).toHaveLength(2);
    expect(d.reason).toMatch(/did not give the grade/);
  });

  it('asks when two items fit equally', () => {
    const d = run('1/2-13 x 2 304 hex bolt', ['Acme Hex Bolt 1/2-13 x 2 304', 'Zenith Hex Bolt 1/2-13 x 2 304']);
    expect(d).toMatchObject({ decision: 'needs_choice', reason: '2 items fit everything the buyer wrote' });
  });

  it('asks when the catalog does not state what the buyer asked for', () => {
    expect(run('1/2-13 x 2 gr 8 hex bolt', ['Hex Bolt 1/2-13 x 2 steel']).decision).toBe('needs_choice');
  });

  it('never offers a wrong size as a match', () => {
    const d = run('1/2-13 x 1-1/2 304 hex bolt', ['Hex Bolt 1/2-13 x 1 304 SS']);
    expect(d).toMatchObject({ decision: 'no_match', chosen: null });
    expect(d.reason).toContain('buyer asked for length 1.5, item is 1');
  });

  it('offers the nearest size first when nothing fits', () => {
    const d = run('1/2-13 x 2-1/4 304 hex bolt', ['Hex Bolt 1/2-13 x 3/4 304', 'Hex Bolt 1/2-13 x 3 304', 'Hex Bolt 1/2-13 x 2 304']);
    expect(d.alternatives[0]!.catalogItemId).toBe('Hex Bolt 1/2-13 x 2 304');
  });

  it('does not match on too little information, or on nothing', () => {
    expect(run('hex bolt', ['Hex Bolt']).decision).toBe('needs_choice');
    expect(run('widget', []).decision).toBe('no_match');
  });

  it('lets the review step veto, never promote', () => {
    const c = cand('1/2-13 x 2 304 hex bolt', 'Hex Bolt 1/2-13 x 2 304');
    expect(decideFromSearch([c], new Set([c.catalogItemId])).decision).toBe('needs_choice');
  });
});

describe('decideKnown', () => {
  it('goes to a person when the part number and the description disagree', () => {
    expect(decideKnown(cand('1/2-13 x 2 316 hex bolt', 'Hex Bolt 1/2-13 x 2 304'), 0.99, 'Part number matches')).toMatchObject({
      decision: 'needs_choice',
      chosen: null,
      reason: 'Part number matches, but buyer asked for material stainless 316, item is stainless 304',
    });
  });
});

describe('wording that is the item\'s own', () => {
  const c = (id: string, evidence: DecisionCandidate['evidence'] = []): DecisionCandidate => ({ catalogItemId: id, score: 1, stage: 'RETRIEVAL', conflicts: [], evidence });
  const adds = { attribute: 'wording', state: 'item_adds' as const, requested: null, item: 'anchoring', reliability: 'low' as const };

  it('matches the one item with exactly that wording', () => {
    const d = decideFromSearch([c('b'), c('a')], new Set(), 'a');
    expect(d).toMatchObject({ decision: 'matched', chosen: { catalogItemId: 'a' }, reason: 'The buyer wrote exactly what the item is called' });
  });

  it('asks when another item is a special version of it', () => {
    expect(decideFromSearch([c('a'), c('b', [adds])], new Set(), 'a').decision).toBe('needs_choice');
  });

  it('asks when the review step has a doubt, or a size contradicts', () => {
    expect(decideFromSearch([c('a')], new Set(['a']), 'a').decision).toBe('needs_choice');
    const clash = c('a', [{ attribute: 'length', state: 'conflict', requested: '2', item: '3', reliability: 'high' }]);
    expect(decideFromSearch([clash], new Set(), 'a').decision).toBe('no_match');
  });

  it('offers it first when it asks', () => {
    expect(decideFromSearch([c('b', [adds]), c('a')], new Set(), 'a').alternatives[0]!.catalogItemId).toBe('a');
  });
});

describe('wording much like what this customer confirmed before', () => {
  const asked = '1/2-13 x 2 hex bolt';
  const items = ['Hex Bolt 1/2-13 x 2 Grade 5 Zinc', 'Hex Bolt 1/2-13 x 2 Grade 8 Zinc'];
  const before = { candidate: cand(asked, items[1]!), wording: 'hex bolts 1/2-13 x 2' };

  it('puts the item they got first and says why, and still asks', () => {
    const d = offerRemembered(run(asked, items), before);
    expect(d).toMatchObject({ decision: 'needs_choice', chosen: null });
    expect(d.alternatives.map((a) => a.catalogItemId)).toEqual([items[1], items[0]]);
    expect(d.reason).toContain('“hex bolts 1/2-13 x 2”');
  });

  it('never fills a line, even when the item agrees with everything', () => {
    const full = '1/2-13 x 2 304 hex bolt';
    const item = 'Hex Bolt 1/2-13 x 2 304 SS';
    const d = offerRemembered(run(full, []), { candidate: cand(full, item), wording: 'hex bolts 1/2-13 x 2 304' });
    expect(d).toMatchObject({ decision: 'needs_choice', chosen: null });
    expect(d.alternatives[0]!.catalogItemId).toBe(item);
  });

  it('leaves a line alone that is already matched', () => {
    const matched = run('1/2-13 x 2 304 hex bolt', ['Hex Bolt 1/2-13 x 2 304 SS']);
    expect(offerRemembered(matched, before)).toBe(matched);
  });

  it('does not offer an item that contradicts the line', () => {
    const d = run('3/8-16 x 2 hex bolt', items);
    expect(offerRemembered(d, { candidate: cand('3/8-16 x 2 hex bolt', items[1]!), wording: 'x' })).toBe(d);
  });
});

it('says a class and a grade the way they are written', () => {
  expect(['class_12_9', 'a2_70', 'lock_nut', 'stainless_316', null].map(sayValue)).toEqual(['class 12.9', 'a2-70', 'lock nut', 'stainless 316', '']);
});

it('does not offer another kind of product beside one of the right kind', () => {
  const buyer = 'M8-1.25 x 35 socket head cap screw';
  const near = [cand(buyer, 'Lock Washer 3/8 Zinc'), cand(buyer, 'Socket Head Cap Screw M8-1.25 x 40 Class 12.9')];
  expect(decideFromSearch(near).alternatives.map((a) => a.catalogItemId)).toEqual(['Socket Head Cap Screw M8-1.25 x 40 Class 12.9']);
  expect(decideFromSearch([near[0]!]).alternatives).toHaveLength(1);
});
