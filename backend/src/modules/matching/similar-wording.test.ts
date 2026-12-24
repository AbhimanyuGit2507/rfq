import { describe, expect, it } from 'vitest';
import { indexWordings, sameWords } from './similar-wording.js';

describe('two wordings that say the same thing', () => {
  it.each([
    ['nipple brass 3/4 x 4', 'brass nipple 3/4 x 4', 'another order'],
    ['adapter pvc sched 40 1/2 in', 'adapter pvc schedule 40 1/2"', 'an abbreviation and another way to write inches'],
    ['hex nuts 1/2-13 zinc', 'hex nut 1/2-13 zinc', 'a plural'],
    ['coupling, galvanised 2 in', 'coupling galvanized 2 in', 'another spelling'],
    ['gloves with cuff large', 'gloves cuff large', 'a word that says nothing'],
    ['t-shirt navy 2xl', 't shirt navy 2xl', 'a hyphen'],
  ])('%s / %s: %s', (a, b) => expect(sameWords(a, b)).toBe(true));
});

describe('two wordings that differ in something', () => {
  it.each([
    ['hex nut 1/2-13 zinc', 'hex nut 3/8-16 zinc', 'the size'],
    ['nipple brass 3/4 x 4', 'nipple brass 3/4 x 4 x 4', 'one number more'],
    ['shirt golf green 2xl', 'shirt golf navy 2xl', 'the colour'],
    ['jacket navy large', 'jacket navy xlarge', 'one letter in front'],
    ['adapter pvc 1/2 in mipt', 'adapter pvc 1/2 in fipt', 'male and female thread'],
    ['pipe seam 2 in', 'pipe seamless 2 in', 'an ending that says the opposite'],
    ['valve ball brass 1 in', 'valve ball brass 1 in locking', 'one word more'],
    ['gloves with cuff', 'gloves without cuff', 'with and without'],
    ['brass brass nipple 2', 'brass steel nipple 2', 'a word used twice'],
    ['trousers navy 32 x 34', 'trousers navy 34 x 32', 'the same numbers the other way round'],
    ['', '', 'nothing at all'],
    ['4', '4', 'only a number'],
  ])('%s / %s: %s', (a, b) => expect(sameWords(a, b)).toBe(false));
});

describe('looking a wording up among many', () => {
  const find = indexWordings([
    { raw_text_norm: 'nipple brass 3/4 x 4', id: 1 },
    { raw_text_norm: 'nipple brass 3/4 x 6', id: 2 },
    { raw_text_norm: 'gloves nitrile blue large', id: 3 },
  ]);
  it('finds every one that says the same', () => {
    expect(find('brass nipple 3/4 x 6').map((w) => w.id)).toEqual([2]);
    expect(find('large blue nitrile gloves').map((w) => w.id)).toEqual([3]);
  });
  it('finds none when nothing does', () => expect(find('brass nipple 3/4 x 8')).toEqual([]));
});
