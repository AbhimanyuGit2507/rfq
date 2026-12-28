import type { Evidence } from '@cd/contracts';
import { type Line, type LoadedVerticalPack, withoutListNumber, withoutQuantity } from '@cd/vertical-packs';
import { normAliasText, normId } from '../catalog/normalise.js';

/** What follows is another product: the one that the item goes with, or takes the place of. */
const ANOTHER = /\b(?:compatible with|replaces|replacement for|fits|(?:for use|works|used) with|(?:equivalent|equal|similar) to)\b/i;

/** Whether the line gives this number only as that of another product. */
export function isOfAnother(number: string, text: string): boolean {
  const at = ANOTHER.exec(text)?.index;
  const has = (part: string) => part.toLowerCase().includes(number.toLowerCase());
  return at !== undefined && has(text.slice(at)) && !has(text.slice(0, at));
}

/**
 * What could be a part number in a line where nobody marked one: the whole line, then each word with letters
 * and digits that is not a size or a grade. Only one that the catalog has means anything.
 */
export function typedNumbers(line: Line, pack: LoadedVerticalPack): string[] {
  const text = withoutQuantity(line, pack);
  const words = text.split(ANOTHER)[0]!.split(/[\s,;:|()[\]"“”]+/).map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''));
  const mixed = words.filter((w) => /[a-z]/i.test(w) && /\d/.test(w) && pack.unread(w).length > 0);
  return [...new Set([text, ...mixed])].filter((w) => /\d/.test(w) && (normId(w).length >= 5 || isShortNumber(w))).slice(0, 20);
}

/** "LG-N2": too short to be told from a size or a grade by itself, so it counts only if an item has it letter by letter. */
export const isShortNumber = (w: string) => normId(w).length < 5 && /^[a-z]{2,3}-(?=[a-z]*\d)[a-z\d]{1,3}$/i.test(w);

/** The same thing written two ways: `12IN.`, `12"` and `12 inch`; `NO.42` and `#42`; `X1000` and `x 1000`. */
const SPELLINGS: ReadonlyArray<[RegExp, string]> = [
  [/(?:\bno\.?|\bnumber|#)\s*(?=\d)/g, ' # '],
  [/(?<=\d)\s*(?:"|''|″|”|(?:inches|inch|in)\b\.?)/g, ' in '],
  [/(?<=\d)\s*(?:'|′|’|(?:feet|foot|ft)\b\.?)/g, ' ft '],
  [/(?<=\d)\s*(?:gallons?|gal)\b\.?/g, ' gal '],
  [/(?<=\d)\s*(?:ounces?|oz)\b\.?/g, ' oz '],
  [/(?<=\d)\s*(?:pounds?|lbs?)\b\.?/g, ' lb '],
  [/(?<=\d)\s*(?:pieces?|pcs?)\b\.?/g, ' pc '],
  [/(?<=\d)x(?=[\d\s])/g, ' x '],
  [/(?<=\s)x(?=\d)/g, 'x '],
  // 3/4" x 1/8" and 3/4 x 1/8 in
  [/ in\s+x\s+(?=[\d./ -]*\d in )/g, ' x '],
  [/\s*\/\s*/g, '/'],
];

export function wordsOf(s: string): string[] {
  const text = SPELLINGS.reduce((t, [from, to]) => t.replace(from, to), `${s} `.normalize('NFKC').toLowerCase());
  // A point in front stays: .5 is not 5.
  return text.split(/[\s,;]+/).map((w) => w.replace(/[.:]+$/, '')).filter(Boolean);
}

/** All of `some` are in `all`, a repeated word as often as it is repeated. */
function holdsAll(all: readonly string[], some: readonly string[]): boolean {
  const left = [...all];
  return some.every((w) => {
    const at = left.indexOf(w);
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

/**
 * The item the line names word for word. None if another item has all those words too, because the buyer may
 * mean that one, or if the line is only a word or two, or gives no number although the item has one.
 */
export function itemWithSameWording(
  line: Line,
  items: ReadonlyArray<{ id: string; name: string; description?: string | null; specs?: unknown; specs_overrides?: unknown }>,
): string | null {
  const text = withoutListNumber(line.description_raw || line.raw_text);
  if (text.trim().split(/\s+/).length < 3) return null;
  const asked = wordsOf(text);
  const all = items.filter((i) => holdsAll(wordsOf(i.name), asked) || holdsAll(wordsOf(i.description ?? ''), asked));
  const [only] = all;
  if (!only || all.length > 1) return null;
  if (!/\d/.test(text)) {
    const { _src, ...facts } = (only.specs ?? {}) as Record<string, unknown>;
    if (/\d/.test(`${only.description ?? ''} ${Object.values({ ...facts, ...(only.specs_overrides as object) }).join(' ')}`)) return null;
  }
  return [only.name, only.description ?? ''].some((t) => wordsOf(t).join(' ') === asked.join(' ')) ? only.id : null;
}

const lettersAndDigits = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A part number cell that also holds the maker: "Ridge Union 058601", "FERNCO #1002-66". */
export const withMaker = {
  /** What the number could be: the cell without its first words, or without its last. */
  numbers(cell: string): string[] {
    const parts = cell.split(/[\s#:]+/).filter(Boolean).slice(0, 8);
    return parts.slice(1).flatMap((_, i) => [parts.slice(i + 1).join(' '), parts.slice(0, i + 1).join(' ')]);
  },
  names(cell: string, item: { brand: string | null; mpn: string | null }): boolean {
    const [brand, mpn, all] = [item.brand, item.mpn, cell].map((s) => lettersAndDigits(s ?? ''));
    return Boolean(brand && mpn) && (all === brand! + mpn! || all === mpn! + brand!);
  },
};

/** What the line says about the item without what only its part number cell says: "Ridge Union" is a maker, not a union. */
export function factsOutside(cell: string, line: Line, attrs: Record<string, unknown>, pack: LoadedVerticalPack): Record<string, unknown> {
  const inCell = pack.extract(cell);
  const elsewhere = pack.extract(withoutQuantity({ ...line, raw_text: line.raw_text.replaceAll(cell, ' ') }, pack));
  return Object.fromEntries(Object.entries(attrs).filter(([k]) => inCell[k] === undefined || elsewhere[k] !== undefined));
}

const ASKS_FOR_OTHER = new Set(['but', 'not', 'no', 'without', 'except', 'instead', 'replacement', 'replace', 'replaces', 'alternative', 'alternate', 'substitute', 'modified', 'custom']);

/** Words beside a part number that ask for something other than that part as it is. */
export function changesTheItem(evidence: readonly Evidence[], pack: LoadedVerticalPack): string[] {
  const added = evidence.find((e) => e.attribute === 'wording' && e.state === 'buyer_adds')?.requested?.split(', ') ?? [];
  return added.filter((w) => ASKS_FOR_OTHER.has(w) || pack.spec.variant_words.includes(w));
}

/**
 * The key a buyer's wording is remembered under. Saving and looking up must both use this:
 * it drops the quantity, so "24 ea 1/2-13 hex nut" and "100 1/2-13 hex nut" are the same words.
 */
export function aliasKey(
  line: { description_raw?: string | null; raw_text: string; qty?: unknown },
  pack: LoadedVerticalPack,
): string {
  let text = withoutListNumber(line.description_raw?.trim() || line.raw_text);
  const lead = text.match(/^\s*(\d[\d,]*(?:\.\d+)?)\s+(?:([a-z]{1,5})\.?\s+)?/i);
  if (lead && line.qty != null && Number(lead[1]!.replaceAll(',', '')) === Number(String(line.qty))) {
    const unit = lead[2]?.toLowerCase();
    const isUnit = unit !== undefined && pack.spec.uom_synonyms[unit] !== undefined;
    text = text.slice(unit === undefined || isUnit ? lead[0].length : text.search(/[a-z]/i));
  }
  return normAliasText(text, pack.spec.noise_words);
}
