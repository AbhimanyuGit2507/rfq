import type { Evidence } from '@cd/contracts';
import { sayValue } from '@cd/vertical-packs';

/** Where the item on a line is not what the buyer asked for, in words for the buyer. null when it is. */
export function differsFromRequest(line: { catalog_item_id: string | null; match_evidence: unknown }): string | null {
  if (!line.catalog_item_id || !Array.isArray(line.match_evidence)) return null;
  const other = (line.match_evidence as Evidence[])
    .filter((e) => e.state === 'conflict' && e.requested && e.item)
    .map((e) => `${sayValue(e.attribute)} ${sayValue(e.item)}, and you asked for ${sayValue(e.requested)}`);
  return other.length ? `Not exactly what you asked for: ${other.join('; ')}.` : null;
}

const UNIT = /^(?:ea|each|pcs?|pieces?|units?|x|bx|box|boxes|cs|case|cases|pk|pack|packs|ft|feet|lf|lbs?|rl|rolls?|sets?|c|m)$/i;

/**
 * What a buyer wrote, as the name of an item on the quote: without its number in their list, and without the
 * quantity that has a column of its own.
 */
export function asItemName(raw: string | null, qty: string | null, uom: string | null): string | null {
  const text = raw?.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const item = text.replace(/^(?:\d{1,4}[.)]|[-*•–])\s+/, '');
  const [all, number, unit] = /^([\d,]+(?:\.\d+)?)\s*([a-z]+)\b[.,]?\s+(?:of\s+)?/i.exec(item) ?? [];
  const isQty = number && qty !== null && Number(number.replaceAll(',', '')) === Number(qty);
  const named = isQty && (UNIT.test(unit!) || unit!.toLowerCase() === uom?.toLowerCase()) ? item.slice(all!.length) : item;
  return named || text;
}
