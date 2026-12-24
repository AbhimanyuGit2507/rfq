import type { Evidence } from '@cd/contracts';
import { compareAttributes, LoadedVerticalPack } from '@cd/vertical-packs';
import { normAliasText } from '../catalog/normalise.js';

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

export function evidenceFor(
  requested: Record<string, unknown>,
  item: Parameters<typeof itemAttributes>[0],
  pack: LoadedVerticalPack,
): Evidence[] {
  return compareAttributes(pack.spec, requested, itemAttributes(item, pack));
}

/**
 * The key a buyer's wording is remembered under. Saving and looking up must both use this:
 * it drops the quantity, so "24 ea 1/2-13 hex nut" and "100 1/2-13 hex nut" are the same words.
 */
export function aliasKey(
  line: { description_raw?: string | null; raw_text: string; qty?: unknown },
  pack: LoadedVerticalPack,
): string {
  let text = line.description_raw?.trim() || line.raw_text;
  const lead = text.match(/^\s*(\d[\d,]*(?:\.\d+)?)\s+(?:([a-z]{1,5})\.?\s+)?/i);
  if (lead && line.qty != null && Number(lead[1]!.replaceAll(',', '')) === Number(String(line.qty))) {
    const unit = lead[2]?.toLowerCase();
    const isUnit = unit !== undefined && pack.spec.uom_synonyms[unit] !== undefined;
    text = text.slice(unit === undefined || isUnit ? lead[0].length : text.search(/[a-z]/i));
  }
  return normAliasText(text, pack.spec.noise_words);
}
