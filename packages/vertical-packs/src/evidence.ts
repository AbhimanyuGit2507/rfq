import type { Evidence } from '@cd/contracts';
import { compareAttributes } from './compare.js';
import { singular } from './general.js';
import type { LoadedVerticalPack } from './rules.js';

/** "1 COPPER TEE" in an item list is one inch, so it gets its mark. */
const markedName = (name: string, pack: LoadedVerticalPack) =>
  pack.spec.size_starts_name ? name.replace(new RegExp(`^(\\d{1,2})(?=\\s+(?:${pack.spec.size_starts_name})\\b)`, 'i'), '$1"') : name;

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
  const fromName = pack.extract(markedName(item.name, pack));
  const fromDescription = item.description ? pack.extract(item.description) : {};
  return { ...fromDescription, ...fromName, ...setByHand, ...((item.specs_overrides ?? {}) as Record<string, unknown>) };
}

export type Line = {
  raw_text: string;
  description_raw?: string | null;
  qty?: unknown;
  uom_raw?: string | null;
  part_number_raw?: string | null;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The place of a line in a list, "3)" or "Item 3:" or a first column, says nothing about the item. */
export const withoutListNumber = (text: string) => text.replace(/^\s*(?:(?:item|line)\s*#?\s*)?\(?\d{1,3}\s*(?:[).:](?=\s)|[|\t])\s*(?=\S)/i, '');

/** "Grade 8", "x 3", "sch 80", "SS 316": the number after such a word belongs to the item. */
const NUMBER_FOLLOWS = 'x|by|gr|grade|cl|class|sch|sched|schedule|type|size|no|nos|number|num|nema|nps|dn|din|cat|model|style|series|figure|fig|ss|stainless|steel|awg|thhn|thwn|merv|part|item|pn|sku';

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
    // At the end, after a word: "carriage bolt 1/2-13 x 7 zinc 40". Not after a word that a size or a grade follows.
    new RegExp(`(?<=\\s(?!(?:${NUMBER_FOLLOWS})\\b)[a-z]+[\\s,;:|-]+)${NUMBER}\\s*$`, 'i'),
  ];
  // Without a known quantity, only a number with a unit right at the start is certain to be one.
  for (const form of known ? forms : forms.slice(0, 1)) {
    const m = form.exec(text);
    if (m && (!known || isQty(m[1]!))) return `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`.trim();
  }
  return text;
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
  const inName = pack.unread(markedName(item.name, pack));
  const isNumber = (w: string) => /^\d[\d./-]*$/.test(w);
  const inDescription = pack.unread(item.description ?? '').filter((w) => !isNumber(w) || !inName.some(isNumber));
  const onItem = [...inName, ...inDescription];
  const without = (words: readonly string[], others: readonly string[]) => {
    const known = new Set(others.map(singular));
    return [...new Set(words)].filter((w) => !known.has(singular(w)));
  };
  const notOnItem = without(unread, onItem);
  // A word in the name that we do not know can make it a special version. Box counts and codes do not,
  // and a description says much that is true of every item, so there only the known words count.
  const added = without(onItem, unread);
  const variants = added.filter((w) => pack.spec.variant_words.includes(w));
  const unknown = added.filter((w) => !variants.includes(w) && inName.includes(w) && (/^(?:\d?x-)?[a-z]{3,}$/.test(w) || (pack.spec.numbers_matter && isNumber(w))));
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
