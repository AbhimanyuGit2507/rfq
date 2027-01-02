import { compareAttributes, decideFromSearch, decideKnown, decidePicked, evidenceFor, type DecisionCandidate, loadDefaultPack, offerFullest, offerRemembered, readTerms, sayValue, sharedTerms } from '../index.js';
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

it('leaves out items that have next to nothing of what the buyer wrote, beside one that has it all', () => {
  const any = loadDefaultPack('general');
  const search = (line: string, names: string[]) =>
    decideFromSearch(names.map((name) => ({ catalogItemId: name, score: 1, stage: 'RETRIEVAL' as const, conflicts: [], evidence: evidenceFor({}, { name }, any, any.unread(line)) })), undefined, null, any.unread(line).length);
  const [large, extra, liner] = ['Nitrile Gloves 5 Mil Powder Free Blue Large 100/Box', 'Nitrile Gloves 5 Mil Powder Free Blue X-Large 100/Box', 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case'] as const;
  expect(search('nitrile gloves 5 mil powder free blue', [liner, large, extra]).alternatives.map((a) => a.catalogItemId)).toEqual([large, extra]);
  expect(search('nitrile gloves 5 mil powder free blue', [liner]).alternatives).toHaveLength(1);
  const cleaner = search('glass cleaner 1 gallon', ['Glass Cleaner 32 oz Spray Bottle', liner]);
  expect(cleaner.alternatives).toHaveLength(1);
  expect(cleaner.reason).toBe('Buyer wrote “1 gallon”, the item does not mention it. Item says “32, spray, bottle”, the buyer did not');
  expect(search('nitrile gloves 5 mil powder free blue', [extra]).reason).toBe('Item says “x-large, 100”, the buyer did not');
});

describe('decidePicked', () => {
  const any = loadDefaultPack('general');
  const items = [
    { id: 'black', name: 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case' },
    { id: 'clear', name: 'Trash Liner 55 Gallon 1.5 Mil Clear 100/Case' },
    { id: 'old', name: 'Can Liner 55 Gallon 2 Mil Black (discontinued)' },
  ];
  const line = '55 gal can liners 1.5 mil black';
  const candidates = items.map((i): DecisionCandidate => ({
    catalogItemId: i.id, sku: i.id.toUpperCase(), name: i.name, score: 1, stage: 'RETRIEVAL', conflicts: [], evidence: evidenceFor({}, i, any, any.unread(line)), ...(i.id === 'old' ? { retired: true } : {}),
  }));
  const said = (pick: string | null, proof = [{ buyer: 'can liners', item: 'Trash Liner' }], ask: string[] = []) => ({ pick, proof, ask, alsoFits: [] });
  const decide = (s: ReturnType<typeof said>, text = line) => decidePicked(decideFromSearch(candidates), text, candidates, items, s);

  it('reads the item list in the same words as the line', () =>
    expect(candidates[0]!.evidence).toContainEqual({ attribute: 'wording', state: 'buyer_adds', requested: 'can', item: null, reliability: 'high' }));
  it('fills in a pick that is proven by its letters, and shows what was read as what', () => {
    const d = decide(said('black', [{ buyer: 'blk', item: 'Black' }]), '55 gal trash liners 1.5 mil blk');
    expect(d).toMatchObject({ decision: 'matched', chosen: { catalogItemId: 'black' }, reason: 'Everything the buyer wrote is on this item, with “blk” read as “Black”' });
    expect(d.chosen!.evidence).toContainEqual({ attribute: 'wording', state: 'match', requested: 'blk', item: 'Black', reliability: 'medium' });
  });
  it('asks first when only the model says that two words mean the same', () =>
    expect(decide(said('black'))).toMatchObject({ decision: 'needs_choice', chosen: null, alternatives: [{ catalogItemId: 'black' }, {}], reason: 'Probably BLACK, if “can liners” means “Trash Liner”' }));
  it('offers a pick that is not proven first, and says what is open', () =>
    expect(decide(said('black', []))).toMatchObject({ decision: 'needs_choice', chosen: null, alternatives: [{ catalogItemId: 'black' }, {}], reason: 'Probably BLACK, but the item does not say “can”' }));
  it('asks about what the item says and the buyer did not', () =>
    expect(decide(said('black', undefined, ['Black']))).toMatchObject({ decision: 'needs_choice', reason: 'Probably BLACK, but the item says “Black”, the buyer did not' }));
  it('leaves the line as it was without a pick', () => expect(decide(said(null))).toEqual(decideFromSearch(candidates)));
  it('never picks an item that is no longer to be used', () => expect(decide(said('old', [])).chosen).toBeNull());
  it('never picks against a fact that was read as different', () => {
    const against = candidates.map((c) => ({ ...c, evidence: [{ attribute: 'material', state: 'conflict' as const, requested: 'brass', item: 'steel', reliability: 'high' as const }] }));
    expect(decidePicked(decideFromSearch(against), line, against, items, said('black')).chosen).toBeNull();
  });
});

describe('offerFullest', () => {
  const terms = readTerms(sharedTerms());
  const any = { ...loadDefaultPack('general'), terms };
  const offer = (line: string, items: Array<{ id: string; name: string; retired?: boolean }>) => {
    const candidates = items.map((i): DecisionCandidate => ({
      catalogItemId: i.id, sku: i.id, name: i.name, score: 1, stage: 'RETRIEVAL', conflicts: [], evidence: evidenceFor({}, i, any, any.unread(line), line), ...(i.retired ? { retired: true } : {}),
    }));
    return offerFullest(decideFromSearch(candidates), line, candidates, items, terms);
  };
  const [blades, knife] = [{ id: 'BLADE', name: 'Utility Knife Blades, 100 Pack' }, { id: 'KNIFE', name: 'Retractable Utility Knife, 6 in, Gray' }];

  it('puts the one item with every word first, and still asks', () => {
    const d = offer('retractable knife', [blades, knife]);
    expect(d).toMatchObject({ decision: 'needs_choice', chosen: null });
    expect(d.alternatives[0]!.catalogItemId).toBe('KNIFE');
    expect(d.reason).toMatch(/^Only KNIFE has every word of the line, but item says “/);
  });

  it('knows a word by its other names', () =>
    expect(offer('zerk 1/8 npt', [{ id: 'OIL', name: 'Oil Cup 1/8 NPT' }, { id: 'GF', name: 'Grease Fitting, 1/8 NPT, Straight, Steel' }]).reason).toMatch(/^Only GF has/));

  it('says nothing of it when two have every word, the item is no longer sold, or the line is one word', () => {
    expect(offer('retractable knife', [knife, { id: 'K2', name: 'Retractable Safety Knife, Orange' }]).reason).not.toMatch(/^Only/);
    expect(offer('retractable knife', [blades, { ...knife, retired: true }]).reason).not.toMatch(/^Only/);
    expect(offer('retractable', [blades, knife]).reason).not.toMatch(/^Only/);
  });
});

describe('a line that no item has anything in common with', () => {
  const washer = { evidence: [
    { attribute: 'product', state: 'not_stated' as const, requested: null, item: 'flat washer', reliability: 'high' as const },
    { attribute: 'wording', state: 'buyer_adds' as const, requested: 'trash, liners', item: null, reliability: 'high' as const },
  ], conflicts: [], catalogItemId: 'w', sku: 'FW-316', name: 'Flat Washer 1/2', score: 1, source: 'RETRIEVAL' } as unknown as DecisionCandidate;

  it('gets no suggestion', () => {
    expect(decideFromSearch([washer], new Set(), null, 2)).toMatchObject({ decision: 'no_match', alternatives: [], reason: 'None of your items resembles this line' });
  });
  it('still gets what is near in meaning, and what agrees in something', () => {
    expect(decideFromSearch([{ ...washer, meant: 'alike' }], new Set(), null, 2).alternatives).toHaveLength(1);
    // Something is always the nearest, so without a word in common that says nothing.
    expect(decideFromSearch([{ ...washer, meant: 'nearest' }], new Set(), null, 2).alternatives).toEqual([]);
    const oneWord = { ...washer, meant: 'nearest' as const, evidence: [{ ...washer.evidence[0]!, state: 'buyer_adds' as const, requested: 'liner', item: null }] };
    const all = { ...washer, catalogItemId: 'all', evidence: [] };
    expect(decideFromSearch([all, oneWord], new Set(), null, 5).alternatives).toHaveLength(2);
    const sized = { ...washer, evidence: [...washer.evidence, { attribute: 'diameter', state: 'match' as const, requested: '0.5', item: '0.5', reliability: 'high' as const }] };
    expect(decideFromSearch([sized, washer], new Set(), null, 2).alternatives).toEqual([sized]);
  });
});
