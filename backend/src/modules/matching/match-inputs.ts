import type { Evidence } from '@cd/contracts';
import { compareAttributes, LoadedVerticalPack } from '@cd/vertical-packs';
import { normAliasText, normId } from '../catalog/normalise.js';

/**
 * Attributes of a catalog item: re-read from its name so a better parser helps without a
 * re-import, then anything an import or an admin set by hand, which wins.
 */
export function itemAttributes(
  item: { name: string; description?: string | null; specs?: unknown; specs_overrides?: unknown },
  pack: LoadedVerticalPack,
): Record<string, unknown> {
  const { _src, ...stored } = (item.specs ?? {}) as Record<string, unknown> & { _src?: Record<string, string> };
  const setByHand = Object.fromEntries(Object.entries(stored).filter(([k]) => _src?.[k] !== undefined && _src[k] !== 'regex'));
  const fromName = pack.extract(item.name);
  const fromDescription = item.description ? pack.extract(item.description) : {};
  return { ...fromDescription, ...fromName, ...setByHand, ...((item.specs_overrides ?? {}) as Record<string, unknown>) };
}

type Line = {
  raw_text: string;
  description_raw?: string | null;
  qty?: unknown;
  uom_raw?: string | null;
  part_number_raw?: string | null;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The place of a line in a list, "3)" or "Item 3:" or a first column, says nothing about the item. */
const withoutListNumber = (text: string) => text.replace(/^\s*(?:(?:item|line)\s*#?\s*)?\(?\d{1,3}\s*(?:[).:](?=\s)|[|\t])\s*(?=\S)/i, '');

/** The line without its quantity, so "316 ea hex nut" does not read as a 316 stainless nut. */
export function withoutQuantity(line: Line, pack: LoadedVerticalPack): string {
  const text = withoutListNumber(line.raw_text);
  const qty = Number(String(line.qty ?? '').replaceAll(',', ''));
  const known = line.qty != null && Number.isFinite(qty) && qty > 0;
  const units = [...Object.keys(pack.spec.uom_synonyms), 'pcs', 'pc', 'pieces', 'piece', 'ea', 'each', ...(line.uom_raw ? [line.uom_raw.trim().toLowerCase()] : [])]
    .sort((a, b) => b.length - a.length)
    .map(escape)
    .join('|');
  // The same number, however it is written: 1000, 1,000, 1000.0
  const isQty = (raw: string) => Number(raw.replaceAll(',', '')) === qty;
  const NUMBER = '(\\d[\\d,]*(?:\\.\\d+)?)';
  const forms = [
    new RegExp(`^\\W*${NUMBER}[\\s|]*(?:${units})\\b\\.?`, 'i'),
    new RegExp(`\\b(?:qty|quantity)\\W{0,3}${NUMBER}(?:\\s*(?:${units})\\b)?`, 'i'),
    new RegExp(`(?<![\\w./-])${NUMBER}[\\s|]*(?:${units})\\b\\.?`, 'i'),
    new RegExp(`^\\W*${NUMBER}(?=[\\s)]|$)`),
  ];
  // Without a known quantity, only a number with a unit right at the start is certain to be one.
  for (const form of known ? forms : forms.slice(0, 1)) {
    const m = form.exec(text);
    if (m && (!known || isQty(m[1]!))) return `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.trim();
  }
  return text;
}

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
  return [...new Set([text, ...mixed])].filter((w) => /\d/.test(w) && normId(w).length >= 5).slice(0, 20);
}

const RETIRED = /\b(?:do not (?:use|sell|order)|don'?t use|dnu|obsolete|discontinued|superseded|replaced (?:by|with)|use \S+ instead)\b|\*\s*disc?\s*\*/i;
/** "Do not use with oxygen" is a warning about using it. */
const WARNING = /\bdo not use (?:with|near|on|in|for|above|below|if|when|after|until)\b/gi;

/** Whether the company's own record says that this item is no longer to be used, though it is still switched on. */
export function isRetired(item: { name: string }): boolean {
  return RETIRED.test(item.name.replace(WARNING, ''));
}

/** Words of the line that say something about the item which nobody has checked. */
export function unreadWords(line: Line, pack: LoadedVerticalPack): string[] {
  const attrs = (line as { attributes?: { customerPartNumber?: unknown } | null }).attributes;
  let text = withoutQuantity(line, pack);
  for (const known of [line.part_number_raw, attrs?.customerPartNumber]) {
    if (typeof known === 'string' && known.trim()) text = text.replaceAll(known.trim(), ' ');
  }
  return pack.unread(text);
}

export function evidenceFor(
  requested: Record<string, unknown>,
  item: Parameters<typeof itemAttributes>[0],
  pack: LoadedVerticalPack,
  unread: readonly string[] = [],
): Evidence[] {
  const evidence: Evidence[] = compareAttributes(pack.spec, requested, itemAttributes(item, pack));
  // Read apart, or a size that stands in both would be read once and left over once. Where the name gives
  // numbers, those are the item's sizes: the same number somewhere in its description means something else.
  const inName = pack.unread(item.name);
  const isNumber = (w: string) => /^\d[\d./-]*$/.test(w);
  const inDescription = pack.unread(item.description ?? '').filter((w) => !isNumber(w) || !inName.some(isNumber));
  const onItem = [...inName, ...inDescription];
  const notOnItem = [...new Set(unread)].filter((w) => !onItem.includes(w));
  // A word in the name that we do not know can make it a special version. Box counts and codes do not,
  // and a description says much that is true of every item, so there only the known words count.
  const added = [...new Set(onItem)].filter((w) => !unread.includes(w));
  const variants = added.filter((w) => pack.spec.variant_words.includes(w));
  const unknown = added.filter((w) => !variants.includes(w) && inName.includes(w) && /^[a-z]{3,}$/.test(w));
  // The item has every word the buyer wrote, and no size or count that the buyer left out. A number alone is on many.
  const shared = [...new Set(unread)];
  if (shared.some((w) => /^[a-z]{3,}$/.test(w)) && notOnItem.length === 0 && inName.filter(isNumber).every((w) => shared.includes(w))) {
    evidence.push({ attribute: 'wording', state: 'match', requested: shared.join(', '), item: shared.join(', '), reliability: 'high' });
  }
  if (notOnItem.length > 0) {
    evidence.push({ attribute: 'wording', state: 'buyer_adds', requested: notOnItem.join(', '), item: null, reliability: 'high' });
  }
  if (variants.length > 0) {
    evidence.push({ attribute: 'wording', state: 'item_adds', requested: null, item: variants.join(', '), reliability: 'high' });
  }
  if (unknown.length > 0) {
    evidence.push({ attribute: 'wording', state: 'item_adds', requested: null, item: unknown.join(', '), reliability: 'low' });
  }
  return evidence;
}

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
