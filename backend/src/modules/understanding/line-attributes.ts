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
    return known ?? pack.extract(value)[def.key] ?? lower;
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
 * Adds attributes stated in a table column or read by the model to those the vertical pack read from
 * the text. The pack always wins, and a value it called ambiguous stays ambiguous. Anything the pack
 * does not define is dropped, so an invented attribute cannot count for or against a match.
 */
export function mergeAttributes(
  pack: LoadedVerticalPack,
  packed: Record<string, unknown>,
  stated: Record<string, unknown>,
): Record<string, unknown> {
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
    const read = readStated(pack, def, value, { ...stated, ...packed });
    if (read !== undefined) out[key] = read;
  }
  return { ...out, ...packed };
}
