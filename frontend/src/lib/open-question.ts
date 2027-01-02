import { sayValue } from '@cd/vertical-packs/rules';

interface OpenLine {
  catalog_item_id?: string | null;
  match_decision?: string | null;
  match_reason?: string | null;
  alternatives?: ReadonlyArray<{ evidence?: ReadonlyArray<{ attribute: string; state?: string; item: string | null }> | null }> | null;
}

/** The one thing the rep has to settle, as a question when the suggestions differ in a single way. */
export function openQuestion(line: OpenLine): { title: string; detail: string | null } {
  if (line.catalog_item_id) return { title: 'Something is missing on this line', detail: null };
  const alts = line.alternatives ?? [];
  if (line.match_decision === 'no_match' || alts.length === 0) {
    return { title: 'Not among your items', detail: line.match_reason ?? null };
  }
  if (alts.length > 1) {
    const keys = new Set(alts.flatMap((a) => (a.evidence ?? []).map((e) => e.attribute)));
    const differing = [...keys]
      .map((key) => ({
        key,
        values: [...new Set(alts.map((a) => (a.evidence ?? []).filter((e) => e.attribute === key && e.item).map((e) => sayValue(e.item)).join(', ')))],
      }))
      .filter((d) => d.values.length > 1);
    const only = differing[0];
    if (differing.length === 1 && only && only.key !== 'wording' && only.values.length <= 3 && only.values.every(Boolean)) {
      const [last, ...rest] = [...only.values].reverse();
      return { title: `Which ${sayValue(only.key)}: ${rest.reverse().join(', ')} or ${last}?`, detail: null };
    }
    const lacking = alts.some((a) => a.evidence?.some((e) => e.state === 'buyer_adds'));
    if (differing.length === 0 && !lacking) return { title: `${alts.length} items fit equally well`, detail: null };
  }
  return { title: 'Which item is this?', detail: line.match_reason ?? null };
}
