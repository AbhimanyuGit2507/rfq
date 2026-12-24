import { syntheticCatalogCsv } from '@cd/eval';
import { loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { decideFromSearch, type DecisionCandidate } from './decision.js';
import { changesTheItem, evidenceFor, unreadWords, withoutQuantity } from './match-inputs.js';

const pack = loadDefaultPack('fasteners');
const synthetic = syntheticCatalogCsv()
  .trim()
  .split('\n')
  .slice(1)
  .map((row) => {
    const m = row.match(/^([^,]+),[^,]+,"(.*)",fasteners/)!;
    return { sku: m[1]!, name: m[2]!.replaceAll('""', '"') };
  });
const more = [
  { sku: 'SET-CUP', name: 'Socket Set Screw 1/4-20 x 1/2 Cup Point Alloy Black Oxide' },
  { sku: 'LW-050', name: 'Lock Washer 1/2 Zinc Steel' },
  { sku: 'A325-T1', name: 'Structural Bolt 3/4-10 x 2-1/2 A325 Type 1 Hex Plain' },
  { sku: 'FW-250', name: 'Flat Washer 2-1/2 316 Stainless Steel' },
  { sku: 'NYL-050-G5Z', name: 'Nylon Insert Lock Nut 1/2-13 Grade 5 Zinc' },
];
const catalog = [...synthetic, ...more];

/** The same steps the pipeline takes for a typed line, against the whole catalog. */
function ask(rawText: string, qty: string | null, items = catalog) {
  const line = { raw_text: rawText, qty };
  const attrs = pack.extract(withoutQuantity(line, pack));
  const words = unreadWords(line, pack);
  return decideFromSearch(
    items.map((i: { sku: string; name: string; description?: string }): DecisionCandidate => {
      const evidence = evidenceFor(attrs, i, pack, words);
      return {
        catalogItemId: i.sku,
        sku: i.sku,
        score: 1,
        stage: 'RETRIEVAL',
        evidence,
        conflicts: evidence.filter((e) => e.state === 'conflict').map((e) => ({ attribute: e.attribute, requested: e.requested ?? '', item: e.item ?? '' })),
      };
    }),
  );
}

describe('a line that says something we cannot check', () => {
  it.each([
    '3/8-16 x 1-1/2 gr 8 hex cap screw reverse thread',
    '1/4-20 x 1/2 cone point socket set screw alloy black oxide',
    '3/4-10 x 2-1/2 a325 type 3 structural hex bolt plain',
    'm6-1.0x20 low head socket cap screw 12.9 blk ox',
    '5/16-18 hex nut gr 5 zinc jam',
    '5/16-18 jam nut 316 ss',
    '5/16-18 hex nut 316 ss jam nut',
    '5/16-18 x 1 316 ss hex bolt drilled head',
    '1/4-20 x 3/4 hex bolt SS 316 DFARS',
    '1/2-13 x 2, 2-1/2 & 3 gr 8 yellow zinc hhcs',
    '1/2-13 316 ss hex coupling nut',
    '1/2-13 acorn nut 304 ss',
    '1/2-13 square nut 304 ss',
    '1/2-13 castle nut 316',
    '3/8-16 weld nut 304',
    '5/16-18 x 1 gr 5 zinc hex flange bolt',
    '3/8-16 x 1-1/2 gr 5 cad plated hex bolt',
    '3/8-16 x 1-1/2 gr 5 dacromet hhcs',
    '1/4-20 x 1 gr 5 black zinc hex bolt',
    '3/8-16 x 2 gr 5 zinc nickel hex cap screw',
    '3/8-16 x 3 gr 5 zinc tap bolt hex full thread',
    'SHCS M8x1.25x30 12.9 drilled for safety wire',
    '1/2-13 x 2 to 3 inch gr 8 yellow zinc hhcs whatever you have',
    '1/2-13 x 2 1/2 or 3 gr 8 yellow zinc hhcs',
    '5/8 flat washer 316 ss 3" od',
    '5/8 x 1-1/4 flat washer 316 ss',
    '1/2 lockwasher zinc steel hi-collar',
    '1/2-13 unc-3a x 2 gr 8 yellow zinc hhcs',
    '1/2-13 x 2 gr 8 yellow zinc hhcs with nut',
  ])('goes to the rep: %s', (text) => {
    const d = ask(`50 ea ${text}`, '50');
    expect(d.chosen?.sku ?? null).toBeNull();
  });

  it('names the word it could not check', () => {
    expect(ask('50 ea 5/16-18 jam nut 316 ss', '50').reason).toBe('Buyer wrote “jam”, the item does not mention it');
  });

  it('picks the item that carries the word', () => {
    const d = ask('50 ea 5/16-18 jam nut 316 ss', '50', [...catalog, { sku: 'JN-031-316', name: 'NUT HEX JAM 5/16-18 316SS' }]);
    expect(d.chosen?.sku).toBe('JN-031-316');
  });

  it('asks when the only item is a variant the buyer did not mention', () => {
    const d = ask('50 ea 5/16-18 hex nut 316 ss', '50', [{ sku: 'JN-031-316', name: 'NUT HEX JAM 5/16-18 316SS' }]);
    expect(d).toMatchObject({ decision: 'needs_choice', reason: 'Item says “jam”, the buyer did not' });
  });
});

describe('an item that is a special version', () => {
  it.each([
    ['3/8 lock washer zinc', 'Lock Washer 3/8 External Tooth Zinc'],
    ['3/8 flat washer 316 ss', 'Flat Washer 3/8 316 SS Extra Thick'],
    ['3/8-16 x 2 hex bolt grade 8', 'Hex Bolt 3/8-16 x 2 Grade 8 Shoulder'],
    ['3/8-16 x 2 hex bolt grade 8', 'Hex Bolt 3/8-16 x 2 Grade 8 Fully Threaded'],
    ['3/8-16 x 2 hex bolt grade 8', 'Hex Bolt 3/8-16 x 2 Grade 8 Frobnicated'],
  ])('is not filled in for a plain request: %s', (text, name) => {
    expect(ask(text, null, [{ sku: 'SPECIAL', name }]).chosen).toBeNull();
  });

  it('is not taken for the only one that fits because its twin is black', () => {
    const nipples = ['Black', 'Galvanized'].map((f) => ({ sku: f, name: `Pipe Nipple 1-1/2" x 4" ${f}` }));
    expect(ask('1-1/2" x 4" pipe nipple', null, nipples).chosen).toBeNull();
    const nuts = [{ sku: 'B', name: '1/2-13 Hex Nut Grade 5 Black' }, { sku: 'Z', name: '1/2-13 Hex Nut Grade 5 Zinc' }];
    expect(ask('1/2-13 hex nut gr 5', null, nuts).chosen).toBeNull();
    expect(ask('1/2-13 hex nut gr 5 blk', null, nuts).chosen?.sku).toBe('B');
    // Black alone may mean black oxide, or not.
    expect(ask('1/2-13 hex nut gr 5 black', null, [{ sku: 'BO', name: '1/2-13 Hex Nut Grade 5 Black Oxide' }]).chosen).toBeNull();
  });

  it('leaves the choice to the rep when the same thing comes in a material the buyer did not rule out', () => {
    const nipples = ['Black', 'Brass', '304 Stainless Steel'].map((f) => ({ sku: f, name: `Pipe Nipple 3/8" x 5" ${f}` }));
    expect(ask('3/8" x 5" pipe nipple', null, nipples)).toMatchObject({ chosen: null, reason: 'Buyer did not give the finish, item is black' });
    expect(ask('3/8" x 5" pipe nipple black', null, nipples).chosen?.sku).toBe('Black');
    // The grade says steel, so stainless is ruled out and the only finish we have is fine.
    const nuts = [{ sku: 'Z', name: '1/2-13 Hex Nut Grade 5 Zinc' }, { sku: 'SS', name: '1/2-13 Hex Nut 304 Stainless Steel' }];
    expect(ask('1/2-13 hex nut gr 5', null, nuts).chosen?.sku).toBe('Z');
  });

  it('leaves the choice to the rep when a twin is written short', () => {
    const items = [{ sku: 'BLK', name: 'Pipe Nipple 3/8" x 5" Black' }, { sku: 'GAL', name: 'PIPE NPPL 3/8X5 GALV' }];
    expect(ask('3/8" x 5" pipe nipple', null, items)).toMatchObject({ chosen: null, reason: '2 items fit everything the buyer wrote' });
    // Another word that is not short for anything the buyer wrote changes nothing.
    expect(ask('3/8" x 5" pipe nipple', null, [items[0]!, { sku: 'ROD', name: 'ACME BAR 3/8X5 GALV' }]).chosen?.sku).toBe('BLK');
  });

  it('is noticed in the description too', () => {
    const item = { sku: 'X', name: '3/8-16 Hex Nut 316 SS', description: 'Jam, thin pattern' };
    expect(ask('3/8-16 hex nut 316 ss', null, [item])).toMatchObject({ chosen: null, reason: 'Item says “jam, thin”, the buyer did not' });
  });

  it('leaves the choice to the rep when we do not know what the extra word means', () => {
    const plain = { sku: 'P', name: 'Hex Cap Screw 1/2-13 x 2 Grade 5 Zinc' };
    const text = '1/2-13 x 2 gr 5 zinc hex cap screw';
    const d = ask(text, null, [plain, { sku: 'D', name: `${plain.name} Domestic` }]);
    expect(d).toMatchObject({ chosen: null, reason: '2 items fit everything the buyer wrote' });
    expect(d.alternatives.map((a) => a.sku)).toEqual(['P', 'D']);
    // A word that is known to mean another version settles it.
    expect(ask(text, null, [plain, { sku: 'S', name: `${plain.name} Shoulder` }]).chosen?.sku).toBe('P');
  });

  it('is not suspected because of a box count or a code in the name', () => {
    expect(ask('3/8-16 hex nut 316 ss', null, [{ sku: 'X', name: '3/8-16 Hex Nut 316 SS BX100' }]).chosen?.sku).toBe('X');
  });
});

describe('a part number with more words around it', () => {
  const nut = { name: '3/8-16 Hex Nut 316 SS' };
  const changes = (raw_text: string) => {
    const line = { raw_text, qty: '10', part_number_raw: 'HN-38' };
    return changesTheItem(evidenceFor(pack.extract(withoutQuantity(line, pack)), nut, pack, unreadWords(line, pack)), pack);
  };
  it('goes to the rep when they ask for a change or something else', () => {
    expect(changes('10 ea HN-38 but drilled')).toEqual(['but', 'drilled']);
    expect(changes('10 ea replacement for HN-38, not the original')).toEqual(['replacement', 'not']);
    expect(changes('10 ea HN-38 jam')).toEqual(['jam']);
  });
  it('is enough when they do not', () => {
    expect(changes('10 ea HN-38 hex nut for job Miller, ship friday')).toEqual([]);
  });
});

describe('the quantity is not part of the item', () => {
  it.each([
    ['316 ea 1/2-13 hex nut', '316'],
    ['304 pcs 5/8-11 x 3 hex bolt', '304'],
    ['316 pcs 1/2 flat washers', '316'],
    ['1/2-13 hex nut, qty 316', '316'],
    ['1/2-13 hex nut 316 pcs', '316'],
  ])('%s', (text, qty) => {
    expect(ask(text, qty).chosen).toBeNull();
  });

  it('reads "2 1/2" as two of 1/2 when the quantity is 2, and asks when it is not known', () => {
    expect(ask('2 1/2 flat washer 316', '2').chosen?.sku).toBe('FW-050-316');
    expect(ask('2 1/2 flat washer 316', null).chosen).toBeNull();
  });
});

describe('a clear line is still filled in', () => {
  it.each([
    ['100 ea 3/8-16 x 1-1/2 hex cap screw grade 8', '100', 'HCS-038-150-G8Y'],
    ['need 100 pcs 3/8-16 x 1-1/2 hex cap screw gr 8 yellow zinc please', '100', 'HCS-038-150-G8Y'],
    ['25 pcs 1/2-13 x 2-1/2 316 hex bolt', '25', 'HCS-050-250-316'],
    ['1/2-13x2 gr8 hhcs yellow zinc 500pc', '500', 'HCS-050-200-G8Y'],
    ['1/2-13 x 2 grade 8 hex head cap screw, yellow zinc plated - 1,000 pcs', '1000', 'HCS-050-200-G8Y'],
    ['(50) 5/16-18 x 1" 316 stainless steel hex head bolts', '50', 'HCS-031-100-316'],
    ['12 ea 5/8-11 UNC-2A x 3" lg HHCS 18-8 stainless', '12', 'HCS-063-300-304'],
    ['qty 40 - 5/8" flat washers 316 ss', '40', 'FW-063-316'],
    ['50 ea 1/2-13 finished hex nuts 304', '50', 'HN-050-304'],
    ['40 ea M8x1.25x30 SHCS 12.9 blk ox', '40', 'SHCS-M8-30-129'],
    ['60 ea M6-1.0 x 20 mm socket head cap screw A4-80', '60', 'SHCS-M6-20-A4'],
    ['Screw, socket hd cap, M6 x 16, class 12.9', '8', 'SHCS-M6-16-129'],
    ['25 ea 1/2-13 nylon insert lock nut gr 5 zinc', '25', 'NYL-050-G5Z'],
    ['25 ea 1/2-13 nyloc nuts gr 5 zinc', '25', 'NYL-050-G5Z'],
    ['=25 ea 1/2-13 nyloc nuts gr 5 zinc', null, 'NYL-050-G5Z'],
    ['316 ea 1/2-13 hex nut 316 ss', '316', 'HN-050-316'],
  ])('%s', (text, qty, sku) => {
    const d = ask(text, qty);
    expect(d.chosen?.sku ?? d.reason).toBe(sku);
  });
});

it('does not let a size repeated in the description hide that the name has another one', () => {
  const electrical = loadDefaultPack('electrical');
  const item = { name: 'JUNCTION BOX 480V 8 X 6', description: 'JUNCTION BOX 480V 8 X 6. Knockout spacing 7' };
  const line = { raw_text: 'junction box 480v 7 x 6' };
  const wording = evidenceFor(electrical.extract(line.raw_text), item, electrical, unreadWords(line, electrical)).filter((e) => e.attribute === 'wording');
  expect(wording).toMatchObject([{ state: 'buyer_adds', requested: '7' }]);
});

