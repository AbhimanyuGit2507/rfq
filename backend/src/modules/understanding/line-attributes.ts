import { type LoadedVerticalPack, normaliseLengthToBase, parseFastenerSize } from '@cd/vertical-packs';

/** Reads a money cell or value such as "$1,250.50" or "1250.5 USD"; null when it is not a number. */
export function parseMoney(raw: string): string | null {
  const m = raw.trim().match(/^(?:USD|US\$|\$)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(?:USD)?(?:\s*\/?\s*(?:ea|each))?$/i);
  if (!m) return null;
  const plain = m[1]!.replace(/,/g, '');
  return plain.startsWith('.') ? `0${plain}` : plain;
}

const NOTHING = new Set(['-', 'n/a', 'na', 'none', 'null', 'unknown', 'not stated', 'unspecified', 'tbd']);

/** One stated value the way the pack writes it, or undefined when it says nothing usable. */
function readStated(
  pack: LoadedVerticalPack,
  def: LoadedVerticalPack['spec']['attributes'][number],
  value: string,
  all: Record<string, unknown>,
): unknown {
  const lower = value.toLowerCase();
  if (NOTHING.has(lower)) return undefined;
  if (def.type === 'enum') {
    const known = def.values.find((v) => v === lower || v.replaceAll('_', ' ') === lower) ?? def.synonyms?.[lower];
    // A value nobody defined ("cadmium") is kept: it was asked for, and no item can be shown to have it.
    // A bare "8" in a grade column only means something with the name of the column in front.
    return known ?? pack.extract(value)[def.key] ?? pack.extract(`${def.key} ${value}`)[def.key] ?? lower;
  }
  const fastener = pack.spec.size_parser === 'fastener';
  const metric = /^m?\s*(\d+(?:\.\d+)?)\s*(?:mm)?$/i.exec(value);
  if (def.type === 'length') {
    if (def.key === 'diameter' && fastener) {
      if (metric && /m/i.test(value)) return `${Number(metric[1])} mm`;
      const size = parseFastenerSize(value).diameter;
      if (size !== undefined) return size;
    }
    const plain = value.replace(/"|\u201d|\binch(es)?\b/gi, ' in').replace(/\s+/g, ' ').trim();
    const base = def.base_unit;
    const length = normaliseLengthToBase(/[a-z]$/i.test(plain) ? plain : `${plain} ${base}`, base);
    if (typeof length === 'number') return length;
    return metric && /mm/i.test(value) ? `${Number(metric[1])} mm` : undefined;
  }
  if (def.normalise === 'thread_pitch' && fastener) {
    const whole = parseFastenerSize(value).thread_pitch;
    if (whole) return whole;
    const n = /^(\d+(?:\.\d+)?)\s*(tpi|mm)?$/i.exec(value);
    if (!n) return undefined;
    const isMetric = n[2] ? n[2].toLowerCase() === 'mm' : /mm|^m\d/i.test(String(all.diameter ?? ''));
    return `${Number(n[1])} ${isMetric ? 'mm' : 'tpi'}`;
  }
  return lower;
}

/**
 * True when the value repeats what the pack already read, filed under another name: "316" as a grade
 * beside 316 stainless, "hex" as the head of a hex nut. Anything it says beyond that still counts.
 */
function saysNothingNew(
  pack: LoadedVerticalPack,
  def: LoadedVerticalPack['spec']['attributes'][number],
  value: string,
  packed: Record<string, unknown>,
): boolean {
  if (def.type !== 'enum') return false;
  const says = Object.entries(pack.extract(value));
  if (pack.unread(value).length > 0) return false;
  // Only words that tell nothing apart ("cap"), unless this attribute has a value of that name ("steel").
  if (says.length === 0) return !def.values.includes(value.toLowerCase());
  const notCompared = pack.spec.implications.some((i) => i.in.includes(String(packed[i.attribute])) && i.drop.includes(def.key));
  return says.every(([k, v]) => (k === def.key ? notCompared : packed[k] === v));
}

/** A cell from a column of its own, in the words it would have within a description: `2" long`, "grade 8". */
export function cellInWords(pack: LoadedVerticalPack, key: string, value: string, metric: boolean): string {
  if (!/^\d[\d\s./-]*$/.test(value)) return value;
  if (key === 'length' && pack.spec.size_parser === 'fastener') return `${value}${metric ? ' mm' : '"'} long`;
  const named = `${key} ${value}`;
  return pack.extract(value)[key] === undefined && pack.extract(named)[key] !== undefined ? named : value;
}

/**
 * Adds attributes stated in a table column or read by the model to those the vertical pack read from
 * the text. The pack always wins, and a value it called ambiguous stays ambiguous. Anything the pack
 * does not define is dropped, so an invented attribute cannot count for or against a match.
 */
export function mergeAttributes(
  pack: LoadedVerticalPack,
  packed: Record<string, unknown>,
  stated: Record<string, unknown>,
  /** The line itself, when the model read these from it. */
  text = '',
  partNumber: string | null = null,
): Record<string, unknown> {
  // A word of the line under one more name ("drive: socket") is no new fact. The pack has read it, or it is compared
  // with the words of the item as it stands (`unreadWords`).
  const words = new Set(text.toLowerCase().split(/[^a-z0-9]+/));
  const repeats = (value: string) => text !== '' && value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).every((w) => words.has(w));
  const bare = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const isPartNumber = (value: string) => bare(value) === bare(partNumber ?? '') && Object.keys(pack.extract(value)).length === 0;
  // The "1" of "5/8 x 1" is the length already. It is a pitch as well only if the line has it twice.
  const isReadNumber = (value: string) =>
    /^\d+(\.\d+)?$/.test(value) && Object.values(packed).includes(Number(value)) && text.split(/[^\d./-]+/).filter((n) => n === value).length === 1;
  const out: Record<string, unknown> = {};
  const ambiguous = Array.isArray(packed._ambiguous) ? packed._ambiguous : [];
  for (const [key, raw] of Object.entries(stated)) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const value = String(raw).trim();
    if (!value || packed[key] !== undefined || ambiguous.includes(key)) continue;
    if (key === 'unitPrice') {
      const price = parseMoney(value);
      if (price) out.unitPrice = price;
      continue;
    }
    if (key === 'customerPartNumber') {
      out.customerPartNumber = value;
      continue;
    }
    const def = pack.spec.attributes.find((a) => a.key === key);
    if (!def) continue;
    if (def.type !== 'enum' && isReadNumber(value)) continue;
    if (saysNothingNew(pack, def, value, packed) || (def.type === 'enum' && (repeats(value) || isPartNumber(value)))) continue;
    const read = readStated(pack, def, value, { ...stated, ...packed });
    if (read !== undefined) out[key] = read;
  }
  return { ...out, ...packed };
}
