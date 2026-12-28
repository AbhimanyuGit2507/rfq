import { describe, expect, it } from 'vitest';
import { checkPick, generalWords, readGeneral, searchWords } from '../general.js';

const same = (a: string, b: string) => expect(generalWords(a).sort()).toEqual(generalWords(b).sort());

describe('general words', () => {
  it.each([
    ['55 gal trash liners', 'Trash Liner 55 Gallon'],
    ['12x12x6 boxes', 'Box 12 x 12 x 6'],
    ['8" x 800\'', '8 in x 800 ft'],
    ['5 qt', '5 Quart'],
    ['5w30 oil', 'Oil 5W-30'],
    ['r410a', 'R-410A'],
    ['MERV-8', 'MERV 8'],
    ['MERV8', 'MERV 8'],
    ['cul67565', 'CUL-67565'],
    ['20 ga', '20 Gauge'],
    ['60 w lamp', 'Lamp 60 Watt'],
    ['5 l drum', 'Drum 5 Liter'],
    ['gloves size L', 'Glove Large'],
    ['a52 v-belt', 'V-Belt A52'],
    ['two sizes', 'Two Size'],
    ['gray hoodies', 'Hoodie Gray'],
    ['non-sterile', 'nonsterile'],
    ['anti fog', 'Anti-Fog'],
    ['1,000 ct', '1000 Count'],
    ['1.50 mil', '1.5 Mil'],
    ['1 1/2 in', '1-1/2"'],
    ['99% alcohol', 'Alcohol 99 %'],
    ['x-large', 'XL'],
    ['9‑3/4"', '9-3/4 in'],
  ])('%s is %s', (a, b) => same(a, b));

  it.each([
    ['5 gal', '5 qt'],
    ['non-sterile', 'sterile'],
    ['1.5 mil', '15 mil'],
    ['large', 'x-large'],
    ['5w-30', '5w-20'],
    ['1/2', '2'],
    ['-20 F', '20 F'],
  ])('%s is not %s', (a, b) => expect(generalWords(a)).not.toEqual(generalWords(b)));

  it('reads a very long line quickly', () => {
    const began = Date.now();
    generalWords('1 1/2-'.repeat(20_000));
    generalWords('x-'.repeat(50_000));
    expect(Date.now() - began).toBeLessThan(500);
  });
});

describe('readGeneral', () => {
  const items = [
    { id: 'black', name: 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case' },
    { id: 'clear', name: 'Trash Liner 55 Gallon 1.5 Mil Clear 100/Case' },
    { id: 'small', name: 'Trash Liner 33 Gallon 1.2 Mil Black 150/Case' },
    { id: 'ipa1', name: 'Isopropyl Alcohol 99% 1 Gallon' },
    { id: 'ipa5', name: 'Isopropyl Alcohol 99% 5 Gallon Pail' },
  ];
  const pick = (text: string) => readGeneral(text, items).only?.id ?? null;

  it('finds the one item that has everything the buyer wrote', () => {
    expect(pick('55 gal trash liners 1.5 mil black')).toBe('black');
    expect(pick('99% isopropyl alcohol 5 gallon')).toBe('ipa5');
  });
  it('leaves a line that fits two items', () => expect(pick('55 gal trash liners 1.5 mil')).toBeNull());
  it('leaves a line that says something no item has', () => {
    expect(pick('55 gal trash liners 3 mil black')).toBeNull();
    expect(pick('55 gal trash liners 1.5 mil red')).toBeNull();
  });
  it('leaves a line that says too little', () => expect(pick('alcohol')).toBeNull());
});

describe('searchWords', () => {
  it.each([
    ['55 gal trash liners', ['gal', 'gallon', 'gallons', 'liner', 'liners', '55']],
    ['12 x 12 x 6 box', ['12x12x6', 'boxes', '6']],
    ['r410a', ['r-410a', '410a', 'r410a']],
    ['5w30', ['5w-30', '5w30']],
    ['xl gloves', ['xl', 'x-large', 'xlarge']],
  ])('looks for %s in every spelling', (text, words) => expect(searchWords(text)).toEqual(expect.arrayContaining(words)));
  it('stays short', () => expect(searchWords('bolt nut washer '.repeat(80)).length).toBeLessThan(20));
});

describe('checkPick', () => {
  const list = [
    { id: 'tape', name: '3 YLLW CAUTION TAPE' },
    { id: 'red', name: '3 RED DANGER TAPE' },
    { id: 'liner', name: 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case' },
    { id: 'clear', name: 'Trash Liner 55 Gallon 1.5 Mil Clear 100/Case' },
    { id: 'wash', name: 'WSHR FLT 1/2 ZN' },
    { id: 'base', name: 'Pedestrian Button Base, Polara Bulldog' },
    { id: 'pen60', name: 'BIC RND STIC BP 1.0MM BLU 60PK' },
    { id: 'pen12', name: 'BIC RND STIC BP 1.0MM BLU 12PK' },
    { id: 'gloveL', name: 'GLV NTRL BLU LRG' },
  ];
  const check = (line: string, pick: string, proof: Array<[string, string]> = [], more: { ask?: string[]; alsoFits?: string[] } = {}) =>
    checkPick(line, list, { pick, proof: proof.map(([buyer, item]) => ({ buyer, item })), ask: more.ask ?? [], alsoFits: more.alsoFits ?? [] });

  it('takes a pick whose every word is on the item or explained', () => {
    expect(check('3 inch yellow caution tape', 'tape', [['3 inch', '3'], ['yellow', 'YLLW']]).problem).toBeNull();
    expect(check('55 gal black can liners 1.5 mil', 'liner', [['can liners', 'Trash Liner']]).problem).toBeNull();
    expect(check('blue Bic Round Stic ballpoint pens, 1.0 mm, pack of 60', 'pen60', [['blue', 'BLU'], ['Round', 'RND'], ['ballpoint pens', 'BP'], ['pack of 60', '60PK']]).problem).toBeNull();
  });
  it('takes a size in inches for one that the list gives without its unit, and for no other unit', () => {
    expect(checkPick('3 inch caution tape', [{ id: 'a', name: '3 CAUTION TAPE' }], { pick: 'a', proof: [], ask: [], alsoFits: [] }).problem).toBeNull();
    expect(checkPick('3 inch caution tape 1000 ft', [{ id: 'a', name: '3 CAUTION TAPE 1000FT' }], { pick: 'a', proof: [], ask: [], alsoFits: [] }).problem).toBeNull();
    expect(checkPick('3 inch caution tape', [{ id: 'a', name: '3 FT CAUTION TAPE' }], { pick: 'a', proof: [], ask: [], alsoFits: [] }).problem).toMatch(/inch/);
  });
  it('says which words were read as which', () =>
    expect(check('55 gal black can liners 1.5 mil', 'liner', [['can liners', 'Trash Liner']]).explained).toEqual([{ buyer: 'can liners', item: 'Trash Liner' }]));
  it('refuses a word that nobody explained', () => expect(check('55 gal black can liners 1.5 mil', 'liner').problem).toMatch(/can/));
  it('refuses proof that is not in the line or not on the item', () => {
    expect(check('55 gal black can liners 1.5 mil', 'liner', [['bin liners', 'Trash Liner']]).problem).toMatch(/can/);
    expect(check('55 gal black can liners 1.5 mil', 'liner', [['can liners', 'Garbage Bag']]).problem).toMatch(/can/);
  });
  it('never takes one figure for another', () => {
    expect(check('55 gal black trash liners 3 mil', 'liner', [['3 mil', '1.5 Mil']]).problem).toMatch(/3/);
    expect(check('bic round stic pens 1.0mm blue pack of 50', 'pen60', [['round', 'RND'], ['pens', 'BP'], ['blue', 'BLU'], ['pack of 50', '60PK']]).problem).toMatch(/50/);
  });
  it('never takes one color or size for another', () => {
    expect(check('55 gal red trash liners 1.5 mil', 'liner', [['red', 'Black']]).problem).toMatch(/red/);
    expect(check('nitrile gloves blue medium', 'gloveL', [['nitrile', 'NTRL'], ['gloves', 'GLV'], ['blue', 'BLU'], ['medium', 'LRG']]).problem).toMatch(/medium/);
  });
  it('refuses when a second item fits with the same reading', () =>
    expect(check('55 gal can liners 1.5 mil', 'liner', [['can liners', 'Trash Liner']]).problem).toMatch(/another item/));
  it('refuses when the model names another item that may be meant, or something to ask', () => {
    expect(check('polara bulldog pedestrian button', 'base', [], { ask: ['Base'] }).problem).toMatch(/Base/);
    expect(check('3 in yellow caution tape', 'tape', [['3 in', '3'], ['yellow', 'YLLW']], { alsoFits: ['red'] }).problem).toMatch(/another item/);
  });
  it('names what is not on the item the way it was written', () =>
    expect(checkPick('red glass cleaner 1 gallon', [{ id: 'a', name: 'Glass Cleaner 32 oz' }], { pick: 'a', proof: [], ask: [], alsoFits: [] }).problem).toBe('the item does not say “red, 1 gallon”'));
  it.each([
    ['yellow', 'YLLW'], ['round', 'RND'], ['filter', 'FLTR'], ['extension', 'EXT'], ['6 pack', 'PK6'], ['pack of 10', '10/PKG'], ['12‑piece', '12PC'],
    ['24 units per case', '24 EA/MC'], ['wave‑break', 'WAVEBREAK'], ['135‑degree', '135D'],
  ])('takes “%s” for “%s” by itself, letter by letter or as a count', (buyer, item) => {
    const { problem, unsure } = checkPick(`${buyer} blue widget`, [{ id: 'a', name: `WIDGET BLUE ${item}` }], { pick: 'a', proof: [{ buyer, item }], ask: [], alsoFits: [] });
    expect([problem, unsure]).toEqual([null, []]);
  });
  it.each([
    ['can liners', 'Trash Liner'], ['RTU', 'PRE-MIX'], ['soft‑glove', 'SW GLOVE'], ['tool set', 'TOOL'], ['cleaning', 'CLEANER'], ['oil‑based', 'OIL'], ['box of 100', '100/PK'], ['12 pieces', '12 PK'], ['BP', 'Blood Pressure'],
  ])('is not sure that “%s” means “%s”', (buyer, item) => {
    const { problem, unsure } = checkPick(`${buyer} blue widget`, [{ id: 'a', name: `WIDGET BLUE ${item}` }], { pick: 'a', proof: [{ buyer, item }], ask: [], alsoFits: [] });
    expect([problem, unsure]).toEqual([null, [{ buyer, item }]]);
  });
  it('needs no proof for words that only introduce the item', () =>
    expect(checkPick('seeking a wiper blade, model 18, from Rain', [{ id: 'a', name: 'Rain Wiper Blade 18' }], { pick: 'a', proof: [], ask: [], alsoFits: [] }).problem).toBeNull());
  it('refuses a pick that rests on figures alone', () => expect(check('1/2', 'wash').problem).not.toBeNull());
});
