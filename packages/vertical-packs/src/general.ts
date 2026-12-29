/**
 * Reads any product, without knowing the trade: the same words, sizes and units however they are written.
 * Nothing is looked up, so nothing is taken for the same that is only alike. That is left to the model, whose
 * answer is checked against these words.
 */

import { madeOne, usedTwice, type Terms } from './terms.js';

/** Characters looked at. An item is named in fewer, and a stranger can send any text. */
const READ = 600;

const UNITS: ReadonlyArray<[string, string]> = [
  ['gallons?|gals?', 'gallon'], ['quarts?|qts?', 'quart'], ['pints?', 'pint'], ['pounds?|lbs?', 'lb'],
  ['fl\\.?\\s?oz|fluid ounces?|ounces?|ozs?', 'oz'], ['inch(?:es)?|in', 'inch'], ['feet|foot|ft', 'ft'],
  ['yards?|yds?', 'yard'], ['millimet(?:er|re)s?|mm', 'mm'], ['centimet(?:er|re)s?|cm', 'cm'], ['met(?:er|re)s?|m', 'meter'],
  ['millilit(?:er|re)s?|ml', 'ml'], ['lit(?:er|re)s?|ltr|l', 'liter'], ['microns?|um', 'micron'], ['microlit(?:er|re)s?|ul', 'ul'],
  ['milligrams?|mg', 'mg'], ['kilograms?|kgs?', 'kg'], ['grams?|gms?|gm|g', 'gram'], ['gauge|ga', 'gauge'],
  ['volts?|v', 'volt'], ['amps?|amperes?', 'amp'], ['watts?|w', 'watt'], ['mils?', 'mil'], ['ply', 'ply'],
  ['counts?|ct', 'count'], ['percent|pct', 'percent'], ['degrees?|deg', 'degree'], ['horsepower|hp', 'hp'],
];
const UNIT = UNITS.map(([from, to]) => [new RegExp(`(?<=\\d) ?-?(?:${from})\\b(?!-[a-z])\\.?`, 'g'), ` ${to} `] as const);

export const isUnit = (w: string) => UNITS.some(([, to]) => to === w);

const SIZES: Record<string, string> = { s: 'small', sm: 'small', sml: 'small', m: 'medium', med: 'medium', l: 'large', lg: 'large', lge: 'large', lrg: 'large', '1xl': 'x-large', '1xs': 'x-small' };
const EXTRA = /\b(?:(\d)[\s-]?x|(x+)|(extra|double|triple))[\s-]?(large|lg|small|sm|l|s)\b(?!\/)/g;

/** They tell no two items apart. */
const FILLER = new Set(
  'a an the of for with and or to at by per in on as w each ea x size color colour style type brand item please need want quote us we i our some your'.split(' '),
);

/** What some short forms with a slash would turn into. */
const OTHER_WORDS = new Set('no pc on or to of in as at is by do pr ea cs ct'.split(' '));

const plain = (n: string) => String(Number(n));

const NAMED_UNIT = new RegExp(`(?<=\\d), (?=(?:${UNITS.map(([, to]) => to).join('|')})(?:,|$))`, 'g');

/** "1, gallon" as people write it. */
export const sayWords = (words: string | null | undefined) => (words ?? '').replace(NAMED_UNIT, ' ');

/** The words and figures of a text, each in one spelling, in the order written. */
export function generalWords(text: string): string[] {
  let t = ` ${text.slice(0, READ).replace(/[½¼¾]/g, (c) => ({ '½': ' 1/2', '¼': ' 1/4', '¾': ' 3/4' })[c]!).normalize('NFKC').replace(/[\u2010-\u2014\u2212]/g, '-').toLowerCase()} `;
  t = t
    // "Can you send", but "can liners"
    .replace(/\b(?:(?:can|could|would|will|may) (?:you|i|we)|(?:i|we)['’](?:m|d|ll|re|ve))\b/g, ' ')
    .replace(/(?<=\d),(?=\d{3}\b)/g, '')
    .replace(/\bnon[- ](?=[a-z])/g, 'non')
    .replace(/\banti[- ](?=[a-z])/g, 'anti')
    .replace(/(?<=\d) ?(?:''|["″”])/g, ' inch ')
    .replace(/(?<=\d) ?['′’](?!s\b)/g, ' ft ')
    .replace(/(?<=\d) ?%/g, ' percent ')
    .replace(/\bt[- ]shirt/g, 'tshirt')
    .replace(/\bw\/o\b/g, 'without')
    // S/S and W/P are one short form, S/M is two sizes.
    // N/O would be "no", and P/C a piece.
    .replace(/(?<![\w/])([a-z])\/([a-z])(?![\w/])/g, (all, a: string, c: string) => ((a !== c && 'sml'.includes(a) && 'sml'.includes(c)) || OTHER_WORDS.has(a + c) ? all : `${a}${c}`))
    // Men's gloves are not small.
    .replace(/(?<=[a-z]{2})['’]s\b/g, 's')
    .replace(EXTRA, (_, n: string | undefined, xs: string | undefined, word: string | undefined, size: string) => {
      const times = n ? Number(n) : xs ? xs.length : { extra: 1, double: 2, triple: 3 }[word!]!;
      return ` ${times}x${size[0]!} `;
    })
    // Engine oil: 5W-30, not 5 watts
    .replace(/\b(\d{1,2}) ?w[- ]?(?=\d{2}\b)/g, '$1w')
    // 12x12x6
    .replace(/(?<=\d) ?x ?(?=[\d.])/g, ' x ');
  for (const [from, to] of UNIT) t = t.replace(from, to);
  t = t
    // A minus sign, not a dash between words or numbers
    .replace(/(?<=\s)-(?=\d)/g, 'minus')
    // 1-1/2 and 1 1/2
    .replace(/\b(\d{1,3})[- ](?=\d{1,2}\/\d)/g, '$1+')
    // R-410A, 5W-30, B-52
    .replace(/(?<=\b[a-z]{1,2})-(?=\d)/g, '')
    // MERV-8, MERV8 and MERV 8
    .replace(/(?<=\b[a-z]{3,12})-?(?=\d)/g, ' ');
  const words = t.match(/\d+\+\d+\/\d+|\d+\/\d+|\d*\.\d+|[\p{L}\d]+/gu) ?? [];
  return words
    .map((w) => {
      if (/^\d*\.?\d+$/.test(w)) return plain(w);
      const size = /^([2-9])x([ls])$/.exec(w);
      if (size) return `${size[1]}x-${size[2] === 'l' ? 'large' : 'small'}`;
      return SIZES[w] ?? singular(w.replace('+', '-'));
    })
    .filter((w) => !FILLER.has(w));
}

/** Hoses and hose, boxes and box. */
export function singular(w: string): string {
  if (w.length < 4 || !/^\p{L}+$/u.test(w)) return w;
  if (/(?:ches|shes|xes|sses|zzes)$/.test(w)) return w.slice(0, -2);
  // hoodie, hoodies and berry, berries
  if (/[^aeiou]ies?$/.test(w) && w.length > 4) return w.replace(/ies?$/, 'y');
  if (/[^su]s$/.test(w)) return w.slice(0, -1);
  return w;
}

const isNumber = (w: string) => /^\d[\d./-]*$|^\.\d+$/.test(w);

export interface GeneralItem {
  id: string;
  name: string;
  description?: string | null;
  sku?: string | null;
  mpn?: string | null;
  brand?: string | null;
}

export interface GeneralReading<T extends GeneralItem> {
  /** The one item that has everything the buyer wrote. */
  only: T | null;
  /** For each item what the buyer wrote and it does not have, and what its name adds. */
  compared: Array<{ item: T; shared: string[]; missing: string[]; added: string[] }>;
}

/** Each word of `some` that is in `all`, a repeated one as often as it is repeated, and those that are not. */
export function split(some: readonly string[], all: readonly string[]): { shared: string[]; missing: string[] } {
  const left = [...all];
  const shared: string[] = [];
  const missing: string[] = [];
  for (const w of some) {
    const at = left.indexOf(w);
    if (at < 0) missing.push(w);
    else {
      left.splice(at, 1);
      shared.push(w);
    }
  }
  return { shared, missing };
}

export function readGeneral<T extends GeneralItem>(line: string, items: readonly T[]): GeneralReading<T> {
  const asked = generalWords(line);
  const compared = items.map((item) => {
    const name = generalWords(item.name);
    const all = [...name, ...[item.description, item.sku, item.mpn, item.brand].flatMap((t) => generalWords(t ?? ''))];
    return { item, ...split(asked, all), added: split(name, asked).missing };
  });
  const fits = compared.filter((c) => c.missing.length === 0);
  const saysEnough = new Set(asked).size >= 2 && asked.some((w) => !isNumber(w));
  return { only: saysEnough && fits.length === 1 ? fits[0]!.item : null, compared };
}

const SPELLED: Record<string, string[]> = {
  gallon: ['gal', 'gallons'], quart: ['qt', 'quarts'], lb: ['lbs', 'pound', 'pounds'], oz: ['ounce', 'ounces'], inch: ['in'],
  ft: ['foot', 'feet'], yard: ['yd', 'yards', 'yds'], gauge: ['ga'], volt: ['v', 'volts'], amp: ['amps'], watt: ['w', 'watts'],
  count: ['ct'], percent: ['pct'], liter: ['l', 'litre'], gram: ['g', 'gm'], large: ['l', 'lg', 'lrg'], small: ['s', 'sm'], medium: ['m', 'med'],
  'x-large': ['xl', 'xlarge', 'extra'], '2x-large': ['2xl', 'xxl', '2x'], '3x-large': ['3xl', 'xxxl', '3x'], 'x-small': ['xs'],
};

/** The words of a line in the spellings an item list may have them in, to search it with. */
export function searchWords(text: string, terms?: Terms): string[] {
  const said = generalWords(text);
  const words = [...said, ...(terms?.alsoCalled(text) ?? [])];
  const out = new Set<string>();
  for (const w of words) {
    if (/^\p{L}{3,}$/u.test(w) && !SPELLED[w]) out.add(w).add(/(?:ch|sh|x|ss)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
    else out.add(w);
    for (const s of SPELLED[w] ?? []) out.add(s);
    const model = /^([a-z]{1,4})(\d\w*)$/.exec(w);
    if (model) out.add(`${model[1]}-${model[2]}`).add(model[2]!);
    const oil = /^(\d+w)(\d+)$/.exec(w);
    if (oil) out.add(`${oil[1]}-${oil[2]}`);
  }
  for (const m of text.slice(0, READ).toLowerCase().matchAll(/\d+ ?x ?\d+(?: ?x ?\d+)?/g)) out.add(m[0].replaceAll(' ', ''));
  return [...out];
}

interface Pair {
  buyer: string;
  item: string;
}

/** What the model says about one line: the item, and which of the buyer's words stand for which on the item. */
export interface ModelPick {
  pick: string;
  proof: readonly Pair[];
  /** What the item says, the buyer did not, and could make it the wrong one. */
  ask: readonly string[];
  /** Other items that could be meant as well. */
  alsoFits: readonly string[];
}

/** Words around a request that say nothing about the item. */
const TALK = new Set(
  `hi hello hey dear thank thanks pls plz kindly looking look order ordering buy get send give supply provide require required wanted wanting like you your me my am are is
  it that this these those they do does have has some any also just asap urgent qty quantity pc pcs approx about be
  seeking from model style type kind sell`.split(/\s+/),
);

/** One of these is never another one, whatever the model says. */
const APART: ReadonlyArray<readonly string[]> = [
  'black white red blue green yellow orange purple pink brown gray silver gold clear beige tan navy teal ivory amber'.split(' '),
  ['x-small', 'small', 'medium', 'large', 'x-large', '2x-large', '3x-large', '4x-large', '5x-large'],
  'left right'.split(' '), 'male female'.split(' '), 'front rear'.split(' '), 'inner outer'.split(' '), 'indoor outdoor'.split(' '),
];
const ABBREVIATED: Record<string, string> = {
  blk: 'black', bk: 'black', wht: 'white', wh: 'white', blu: 'blue', bl: 'blue', grn: 'green', gn: 'green', yllw: 'yellow', ylw: 'yellow', yel: 'yellow', yw: 'yellow',
  org: 'orange', orn: 'orange', brn: 'brown', gry: 'gray', grey: 'gray', clr: 'clear', pnk: 'pink', prpl: 'purple', slv: 'silver',
  rr: 'rear', frt: 'front', fr: 'front', lh: 'left', rh: 'right', lf: 'left', rt: 'right',
};
const full = (w: string) => ABBREVIATED[w] ?? w;

export function contradict(buyer: readonly string[], item: readonly string[]): boolean {
  return APART.some((group) => {
    const [a, b] = [buyer, item].map((words) => words.map(full).filter((w) => group.includes(w)));
    return a!.length > 0 && b!.length > 0 && !a!.every((w) => b!.includes(w));
  });
}

const LENGTHS = new Set(['inch', 'ft', 'yard', 'mm', 'cm', 'meter', 'mil', 'micron']);

const figures = (s: string) => (s.toLowerCase().match(/\d+/g) ?? []).map(Number).sort((a, b) => a - b).join();
const holds = (all: readonly string[], some: readonly string[]) => split(some, all).missing.length === 0;
const wordsOfItem = (i: GeneralItem) => [i.name, i.description, i.sku, i.mpn, i.brand].flatMap((t) => generalWords(t ?? ''));

/** How many, and of what: PK6, 24 EA/MC. These are all the ways of writing it that code takes for the same. */
const COUNTED: Record<string, string> = Object.fromEntries(
  ['pack pk pkg packet pck', 'piece pc ea each unit', 'case cs mc', 'dozen dz doz', 'box bx', 'roll rl', 'pair pr', 'degree d deg'].flatMap((all) => all.split(' ').map((w) => [w, all.split(' ')[0]!])),
);

/** YLLW is yellow: the same first letter, and the others in the same order. */
function isShortFor(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short === long) return true;
  if (short.length < 2 || short[0] !== long[0] || /\d/.test(short + long)) return false;
  let at = 0;
  for (const c of long) if (c === short[at]) at++;
  return at === short.length;
}

/** Whether a pair can be seen to be the same without knowing what the words mean. */
function provenByLetters(from: readonly string[], to: readonly string[]): boolean {
  if (from.join('') === to.join('')) return true;
  const apart = (words: readonly string[]) => words.flatMap((w) => (/^(?:[a-z]+\d+|\d+[a-z]+)$/.test(w) ? w.match(/[a-z]+|\d+/g)! : [w])).map((w) => COUNTED[w] ?? w).filter((w) => w !== 'piece');
  const left = apart(to);
  const allFound = apart(from).every((w) => {
    const at = left.findIndex((x) => isShortFor(w, x));
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  });
  return allFound && left.length === 0;
}

/** "1 gallon, red": words that stood together stay together. */
function asWritten(asked: readonly string[], words: readonly string[]): string {
  const left = [...words];
  let text = '';
  let near = false;
  for (const w of asked) {
    const at = left.indexOf(w);
    if (at >= 0) text += `${text && (near ? ' ' : ', ')}${left.splice(at, 1)[0]!}`;
    near = at >= 0;
  }
  return text;
}

/**
 * Whether the item the model picked is proven. The model may only say that two wordings mean the same. Every
 * word and figure of the buyer has to be on the item or in such a pair, a figure is never another figure, and
 * no other item may fit when it is read with the same pairs. Pairs that only the model can know to mean the
 * same are `unsure`: a person confirms them. What `terms` has for the same is confirmed by the model naming the item.
 */
export function checkPick(line: string, items: readonly GeneralItem[], said: ModelPick, terms?: Terms): { problem: string | null; explained: Pair[]; unsure: Pair[]; unexplained: string[] } {
  const asked = generalWords(line).filter((w) => !TALK.has(w));
  const chosen = items.find((i) => i.id === said.pick);
  const nothing = { explained: [], unsure: [], unexplained: asked };
  if (!chosen) return { problem: 'the item is not among those found', ...nothing };
  const onChosen = wordsOfItem(chosen);
  const pairs = said.proof
    .map((p) => ({ ...p, from: generalWords(p.buyer).filter((w) => !TALK.has(w)), to: generalWords(p.item) }))
    .filter((p) => p.from.length > 0 && p.to.length > 0 && holds(asked, p.from) && holds(onChosen, p.to) && !contradict(p.from, p.to))
    // A figure may only stand for the same figure: "pack of 60" for "60PK".
    .filter((p) => figures(p.buyer) === '' || figures(p.buyer) === figures(p.item));
  const unexplainedOn = (item: GeneralItem) => {
    const words = wordsOfItem(item);
    let { missing } = split(asked, words);
    // Many lists give a size without its unit. Then it is taken for inches, as a person would.
    if (missing.includes('inch')) {
      const bare = (n: string | undefined) => n !== undefined && isNumber(n) && words.some((w, i) => w === n && !LENGTHS.has(words[i + 1] ?? ''));
      if (asked.every((w, i) => w !== 'inch' || words.includes('inch') || bare(asked[i - 1]))) missing = missing.filter((w) => w !== 'inch');
    }
    const used: Array<(typeof pairs)[number] & { sure?: boolean }> = [];
    const known = missing.length > 0 ? (terms?.between(line, [item.name, item.description]) ?? []) : [];
    const sure = known.map(({ from, to }) => ({ buyer: from.join(' '), item: to.join(' '), from, to, sure: true }));
    for (const p of [...sure, ...pairs]) {
      if (!holds(words, p.to) || !p.from.some((w) => missing.includes(w))) continue;
      used.push(p);
      missing = split(missing, p.from).missing;
    }
    return { missing, used };
  };
  const { missing, used } = unexplainedOn(chosen);
  const explained = used.map(({ buyer, item }) => ({ buyer, item }));
  const unsure = used.filter((p) => !p.sure && !provenByLetters(p.from, p.to)).map(({ buyer, item }) => ({ buyer, item }));
  const answer = (problem: string | null) => ({ problem, explained, unsure, unexplained: missing });
  if (missing.length > 0) return answer(`the item does not say “${asWritten(asked, missing)}”`);
  const twice = usedTwice(asked, onChosen, used.filter((p) => p.sure));
  if (twice.length > 0) return answer(`the item says “${twice.join(' ')}” only once`);
  const twoThings = madeOne(line, [chosen.name, chosen.description], terms);
  if (twoThings) return answer(`the item does not say “${twoThings}”`);
  if (contradict(asked, generalWords(chosen.name))) return answer('the item has another color, size or side');
  if (new Set(asked).size < 2 || asked.every(isNumber)) return answer('the line says too little');
  if (said.alsoFits.some((id) => id !== chosen.id) || items.some((i) => i.id !== chosen.id && unexplainedOn(i).missing.length === 0)) {
    return answer('another item fits as well');
  }
  if (said.ask.length > 0) return answer(`the item says “${said.ask.join(', ')}”, the buyer did not`);
  return answer(null);
}
