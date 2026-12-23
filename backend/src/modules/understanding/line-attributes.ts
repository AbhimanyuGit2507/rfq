import { type VerticalPackSpec, normaliseLengthToBase } from '@cd/vertical-packs';

/** Reads a money cell or value such as "$1,250.50" or "1250.5 USD"; null when it is not a number. */
export function parseMoney(raw: string): string | null {
  const m = raw.trim().match(/^(?:USD|US\$|\$)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(?:USD)?(?:\s*\/?\s*(?:ea|each))?$/i);
  if (!m) return null;
  const plain = m[1]!.replace(/,/g, '');
  return plain.startsWith('.') ? `0${plain}` : plain;
}

/**
 * Adds attributes stated in a table column or read by the model to those the vertical pack read from
 * the text. The pack always wins, and a value it called ambiguous stays ambiguous. Anything the pack
 * does not define is dropped, so an invented attribute cannot count for or against a match.
 */
export function mergeAttributes(
  spec: Pick<VerticalPackSpec, 'attributes'>,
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
    const def = spec.attributes.find((a) => a.key === key);
    if (!def) continue;
    const lower = value.toLowerCase();
    if (def.type === 'length') {
      const length = normaliseLengthToBase(value, def.base_unit);
      if (typeof length === 'number') out[key] = length;
    } else if (def.type === 'enum') {
      const known = def.values.find((v) => v === lower || v.replaceAll('_', ' ') === lower) ?? def.synonyms?.[lower];
      if (known) out[key] = known;
    } else {
      out[key] = lower;
    }
  }
  return { ...out, ...packed };
}
