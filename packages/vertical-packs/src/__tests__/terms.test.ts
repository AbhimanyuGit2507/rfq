import { describe, expect, it } from 'vitest';
import { checkPick, decideFromSearch, evidenceFor, generalWords, loadDefaultPack, notOnItem, readTerms, searchWords, unreadWords } from '../index.js';

const terms = readTerms([
  { wordings: ['trash bag', 'garbage bag', 'can liner', 'trash can liner'] },
  { wordings: ['trash can', 'garbage can'] },
  { wordings: ['grease fitting', 'zerk'] },
  { wordings: ['stainless steel', 'ss', 's/s'] },
  { wordings: ['short sleeve', 's/slv'] },
  { wordings: ['cross drive', 'phillips', 'ph'] },
  { wordings: ['pan head', 'ph'] },
]);
const pack = { ...loadDefaultPack('general'), terms };
const items = (names: string[]) => names.map((name, i) => ({ id: `i${i}`, name }));
const ask = (line: string, names: string[], said = {}) => checkPick(line, items(names), { pick: 'i0', proof: [], ask: [], alsoFits: [], ...said }, terms);
const read = (line: string, name: string) => evidenceFor({}, { name }, pack, unreadWords({ raw_text: line }, pack), line);

describe('words that mean the same', () => {
  it('prove an item without a person having to confirm them', () => {
    expect(ask('55 gal garbage bags, black', ['Can Liner, Black, 55 Gallon'])).toMatchObject({ problem: null, unsure: [], explained: [{ buyer: 'garbage bag', item: 'can liner' }] });
    expect(ask('zerk 1/4-28 straight', ['Grease Fitting, 1/4-28, Straight'])).toMatchObject({ problem: null, unsure: [] });
  });

  it('are found where an item list puts the main word first', () => {
    expect(ask('garbage bags 55 gal black', ['BAG, TRASH, BLACK 55 GAL'])).toMatchObject({ problem: null, unsure: [] });
    // Without the comma it may be a bag for something else, so a person looks.
    expect(ask('garbage bags 55 gal black', ['BAG TRASH BLACK 55 GAL']).problem).toContain('garbage');
  });

  it('are not found across a comma, where they are two things', () => {
    expect(ask('garbage bag black', ['Trash Can, with Liner, Black']).problem).toContain('garbage bag');
  });

  it('do not stand for a part of another thing', () => {
    // A garbage can is not its liner.
    expect(ask('trash can liner black', ['Garbage Can, Black']).problem).toContain('liner');
  });

  it('make another item fit as well', () => {
    expect(ask('garbage bags black', ['Trash Bag, Black', 'Can Liner, Black']).problem).toBe('another item fits as well');
  });

  it('count for nothing where a short form has two meanings', () => {
    expect(ask('ph screw #8', ['Pan Head Screw #8']).problem).toContain('ph');
    const said = { proof: [{ buyer: 'ph', item: 'pan head' }] };
    expect(ask('ph screw #8', ['Pan Head Screw #8'], said).unsure).toEqual([{ buyer: 'ph', item: 'pan head' }]);
  });

  it('confirm what the model says', () => {
    const said = { proof: [{ buyer: 'ss', item: 'stainless steel' }] };
    expect(ask('ss hose clamp', ['Hose Clamp, Stainless Steel'], said)).toMatchObject({ problem: null, unsure: [] });
  });

  it('are read in the evidence for an item, with what they were read as', () => {
    const evidence = read('55 gal garbage bags black', 'Can Liner, Black, 55 Gallon');
    expect(evidence).toEqual([
      expect.objectContaining({ state: 'match', reliability: 'high' }),
      expect.objectContaining({ state: 'match', requested: 'garbage bag', item: 'can liner', reliability: 'low' }),
    ]);
    const candidate = { catalogItemId: 'a', sku: 'TB', name: 'x', score: 1, stage: 'RETRIEVAL' as const, conflicts: [], evidence };
    // The shared list alone is a suggestion. What the company says itself is proof.
    expect(decideFromSearch([candidate]).decision).toBe('needs_choice');
    const own = { ...pack, terms: readTerms([{ wordings: ['Can liner', 'garbage bag'], own: true }]) };
    const line = '55 gal garbage bags black';
    expect(decideFromSearch([{ ...candidate, evidence: evidenceFor({}, { name: 'Can Liner, Black, 55 Gallon' }, own, unreadWords({ raw_text: line }, own), line) }]).decision).toBe('matched');
    expect(decideFromSearch([{ ...candidate, evidence: read('garbage bags black', 'Garbage Can, Black') }]).decision).not.toBe('matched');
  });

  it('say that a bag is meant, not what the goods come in', () => {
    // Every other word is on the can as well.
    expect(read('garbage bags 55 gal black', 'Garbage Can, Black, 55 Gal').find((e) => e.state === 'buyer_adds')?.requested).toBe('bag');
    expect(read('garbage bags 55 gal black', 'Garbage Bag, Black, 55 Gal').map((e) => e.state)).toEqual(['match']);
    expect(read('bag of zerks', 'Grease Fitting').some((e) => e.state === 'buyer_adds')).toBe(false);
  });

  it('are not missing on an item that says it in other words', () => {
    expect(notOnItem('garbage bags black', ['Can Liner, Black'], terms)).toEqual([]);
    expect(notOnItem('garbage bags black', ['Garbage Can, Black'], terms)).toEqual(['bag']);
  });

  it('are searched for too', () => {
    expect(searchWords('garbage bags', terms)).toEqual(expect.arrayContaining(['trash', 'liner', 'bags']));
    expect(searchWords('ph screw', terms)).toEqual(expect.arrayContaining(['phillips', 'pan']));
  });

  it('are told to the model with every meaning they have', () => {
    expect(terms.about('ph screw ss')).toEqual(['ph = cross drive, phillips', 'ph = pan head', 'ss = stainless steel']);
  });

  it('of the company come before the shared ones', () => {
    const own = readTerms([{ wordings: ['pan head', 'ph'] }, { wordings: ['public health sticker', 'ph'], own: true }]);
    expect(checkPick('ph blue', items(['Public Health Sticker, Blue']), { pick: 'i0', proof: [], ask: [], alsoFits: [] }, own)).toMatchObject({ problem: null, unsure: [] });
    expect(checkPick('ph blue', items(['Pan Head, Blue']), { pick: 'i0', proof: [], ask: [], alsoFits: [] }, own).problem).toContain('ph');
  });

  it('of the company add to a shared entry whose usual name they start with', () => {
    const shared = [{ wordings: ['grease fitting', 'zerk'] }];
    const own = readTerms([...shared, { wordings: ['zerk', 'alemite nipple'], own: true }, { wordings: ['Grease Fittings', 'zirk'], own: true }]);
    const item = ['Grease Fitting, Straight'];
    for (const word of ['zerk', 'zirk', 'alemite nipple']) {
      expect(checkPick(`${word} straight`, items(item), { pick: 'i0', proof: [], ask: [], alsoFits: [] }, own), word).toMatchObject({ problem: null, unsure: [] });
    }
  });

  it('leave out what says nothing or contradicts itself', () => {
    const odd = readTerms([{ wordings: ['red tape', 'blue tape'] }, { wordings: ['a', 'bolt'] }, { wordings: ['5', 'five'] }]);
    expect(odd.size).toBe(0);
  });
});

describe('short forms with a slash', () => {
  it('are one word', () => {
    expect(generalWords('S/S W/P valve w/o lid')).toEqual(['ss', 'wp', 'valve', 'without', 'lid']);
    expect(generalWords('gloves S/M')).toEqual(['glove', 'small', 'medium']);
    expect(generalWords('hammer w/ handle')).toEqual(['hammer', 'handle']);
  });
});
