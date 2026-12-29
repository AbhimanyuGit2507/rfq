import { describe, expect, it } from 'vitest';
import { decideFromSearch, decidePicked, type DecisionCandidate, evidenceFor, loadDefaultPack, readTerms, sharedTerms, unreadWords, withoutQuantity } from '../index.js';

const terms = readTerms(sharedTerms());

/** What becomes of a line with these items, on its own and when the model names the first one. */
const decide = (line: string, names: string[], packName = 'general') => {
  const pack = { ...loadDefaultPack(packName), terms };
  const read = { raw_text: line };
  const items = names.map((name, i) => ({ id: `i${i}`, name }));
  const candidates = items.map((i): DecisionCandidate => {
    const evidence = evidenceFor(pack.extract(withoutQuantity(read, pack)), i, pack, unreadWords(read, pack), line);
    return { catalogItemId: i.id, sku: i.id, name: i.name, score: 1, stage: 'RETRIEVAL', conflicts: evidence.filter((e) => e.state === 'conflict').map((e) => ({ attribute: e.attribute, requested: e.requested!, item: e.item! })), evidence };
  });
  const bySearch = decideFromSearch(candidates);
  return [bySearch, decidePicked(bySearch, line, candidates, items, { pick: 'i0', proof: [], ask: [], alsoFits: [] }, terms)];
};

describe('lines that sound like another item', () => {
  it.each([
    // Two things are not the one thing that has both names.
    ['trash can with liner, 32 gallon, black', 'Garbage Bag, 32 Gallon, Black'],
    ['tire and tube 4.10/3.50-4', 'Inner Tube 4.10/3.50-4'],
    ['switch with cover plate, white 15A', 'Switch Plate, White, 15A'],
    ['utility knife and blades 5 pk', 'Razor Knife Blade 5 pk'],
    ['paint roller with cover 9 in', 'Roller Sleeve 9 in'],
    ['vacuum pump and oil 1 qt', 'Vacuum Pump Fluid 1 qt'],
    ['plastic cap for nut 1/2', 'Dome Nut 1/2 Plastic'],
    ['utility knife and blades 5 pk', 'Utility Knife Blade 5 pk'],
    ['paint roller w/cover 9 in', 'Paint Roller Cover 9 in'],
    ['mop and bucket 32 oz blue', 'Mop Pail 32 oz blue'],
    ['toilet with flapper white', 'Toilet Tank Flapper white'],
    ['box of tape 2 in x 55 yd clear', 'Box Tape 2 in x 55 yd clear'],
    // One word of the item cannot answer for two of the line.
    ['tape gun with tape 2 in', 'Packing Tape Gun 2 in'],
    ['cable for battery terminal end 4 ga', 'Battery cable end 4 ga'],
    ['trash can and can liner 32 gal', 'Trash Bag 32 gal'],
    // What makes it a kind of its own is said, and the item does not have it.
    ['all terrain tire 265/70R17', 'Tire 265/70R17 M/T'],
    ['plug and play led tube T8 4 ft 18W', 'LED Tube, T8, 4 ft, 18W, Type B'],
    ['colored pencils 12 ct', 'Pencil 12 ct'],
    ['extra heavy duty extension cord 12/3 50 ft', 'Heavy Duty Extension Cord 12/3 50 ft'],
    ['extra virgin olive oil 1 gal', 'Virgin Olive Oil 1 gal'],
    ['large jaw coupling 5/8 bore', 'Jaw Coupling 5/8 bore'],
    ['mens small gloves, leather, tan, 12 pr', 'Mens Leather Gloves Tan 12 PR'],
    ['womens small polo navy cotton 2 pk', 'Ladies Polo Navy Cotton 2 PK'],
    // "No" and "pc" are words of their own.
    ['door contact no wire 24V', 'Door Contact, Normally Open, Wire, 24V'],
    ['normally open pressure switch 40 psi', 'Pressure Switch, 40 PSI, No. 2'],
    ['poly cotton apron white 12 pc', 'Apron, White, 12 pc'],
    // The main word first, without a comma, may as well be the thing itself.
    ['acorn nut plastic 1/2', 'Plastic Nut Cap 1/2'],
    // The same words and sizes, at the wrong ends.
    ['1/2 mip x 3/4 fip brass adapter', 'Brass Adapter 3/4 mip x 1/2 fip'],
    ['1/2 MIP x 3/4 FIP brass adapter', 'Brass Adapter 3/4 MPT x 1/2 FPT'],
  ])('are left to a person, also when the model is wrong: %s', (line, item) => {
    for (const d of decide(line, [item])) expect(d.chosen).toBeNull();
  });

  it('are left to a person with the rules of a trade', () => {
    for (const [line, item, pack] of [['extra heavy steel pipe nipple 1/2 x 4', 'Steel Pipe Nipple, Heavy, 1/2 x 4', 'pvf'], ['normally open pushbutton 22mm no light', 'Pushbutton 22mm light normally open', 'electrical']] as const) {
      for (const d of decide(line, [item], pack)) expect(d.chosen, line).toBeNull();
    }
  });
});

describe('two things of which the item has both', () => {
  it('are filled in as before', () => {
    expect(decide('hammer with handle 16 oz', ['Hammer with Handle 16 oz'])[0]!.chosen).not.toBeNull();
    expect(decide('claw hammer 16 oz for wood', ['Claw Hammer 16 oz Wood'])[0]!.chosen).not.toBeNull();
  });
});

describe('what only the shared list takes for the same', () => {
  const [line, item] = ['garbage bags 55 gallon black', 'Can Liner, 55 Gallon, Black'];

  it('is a suggestion by itself, with the question to answer', () => {
    const [bySearch] = decide(line, [item]);
    expect(bySearch).toMatchObject({ decision: 'needs_choice', chosen: null, reason: 'Fits if “garbage bag” means “can liner”' });
    expect(bySearch!.alternatives[0]!.catalogItemId).toBe('i0');
  });

  it('is proof when the model names the same item', () => expect(decide(line, [item])[1]).toMatchObject({ decision: 'matched', chosen: { catalogItemId: 'i0' } }));

  it('keeps an item with the very words from being filled in, as either may be meant', () => {
    expect(decide(line, ['Garbage Bag, 55 Gallon, Black', item])[0]!.chosen).toBeNull();
  });

  it('is still found with a word between that belongs to the name', () => {
    expect(decide('hook & loop tape 1 in black', ['Velcro Tape, 1 in, Black'])[0]!.alternatives).toHaveLength(1);
    expect(terms.same('hook and loop', 'hook & loop')).toBe(true);
    expect(terms.same('hook and loop', 'hook loop')).toBe(false);
  });
});
