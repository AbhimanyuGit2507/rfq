import type { VerticalPackSpec } from './schema.js';

/**
 * How one attribute of a catalog item stands against what the buyer wrote.
 * Only `match` counts as agreement; every other state is a reason to ask.
 */
export type EvidenceState =
  | 'match'
  | 'conflict'
  | 'missing_on_item'
  | 'item_less_specific'
  | 'buyer_less_specific'
  | 'buyer_ambiguous'
  | 'not_stated';

export interface AttributeEvidence {
  attribute: string;
  state: EvidenceState;
  requested: string | null;
  item: string | null;
  reliability: 'high' | 'medium' | 'low';
}

/** A stored value the way it is written on a drawing: class 12.9, A2-70, lock nut. */
export const sayValue = (v: string | null): string =>
  (v ?? '').replace(/^class_(\d+)_(\d+)$/, 'class $1.$2').replace(/^(a\d)_(\d+)$/, '$1-$2').replaceAll('_', ' ');

/** An 8 in tee and an 8 x 6 in tee may be the same one: the first says less. */
const startsWithSizes = (all: string, some: string) => all.startsWith(`${some} x `);

/** Threaded by glued: what was asked for, or a part of it. */
const ends = (v: string) => v.split(' x ');
const partOf = (some: string, all: string) => all.includes(' x ') && ends(some).every((v) => ends(all).includes(v));

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

export function compareAttributes(
  spec: VerticalPackSpec,
  requested: Record<string, unknown>,
  item: Record<string, unknown>,
): AttributeEvidence[] {
  const canon = new Map<string, string>();
  for (const [a, b] of spec.equivalences) canon.set(b.toLowerCase(), a.toLowerCase());
  const norm = (v: unknown) => {
    const s = String(v).trim().toLowerCase();
    return canon.get(s) ?? s;
  };
  const ambiguous = new Set(Array.isArray(requested._ambiguous) ? (requested._ambiguous as string[]) : []);
  const out: AttributeEvidence[] = [];

  for (const attr of spec.attributes) {
    const r = requested[attr.key];
    const i = item[attr.key];
    const push = (state: EvidenceState) =>
      out.push({
        attribute: attr.key,
        state,
        requested: present(r) ? String(r) : null,
        item: present(i) ? String(i) : null,
        reliability: attr.reliability,
      });

    if (ambiguous.has(attr.key)) push('buyer_ambiguous');
    else if (!present(r) && !present(i)) continue;
    else if (!present(r)) push('not_stated');
    else if (!present(i)) push('missing_on_item');
    else if (attr.type === 'length' && typeof r === 'number' && typeof i === 'number') {
      push(Math.abs(r - i) <= (Number(attr.tolerance) || 0.001) ? 'match' : 'conflict');
    } else if (norm(r) === norm(i)) push('match');
    else if (attr.type === 'enum' && attr.covers?.[norm(i)]?.includes(norm(r))) push('match');
    else if (attr.type === 'enum' && attr.covers?.[norm(r)]?.includes(norm(i))) push('item_less_specific');
    else if (attr.type === 'enum' && attr.combine && partOf(norm(r), norm(i))) push('buyer_less_specific');
    else if (attr.type === 'enum' && attr.combine && partOf(norm(i), norm(r))) push('item_less_specific');
    else if (attr.type === 'enum' && attr.broader?.[norm(r)]?.includes(norm(i))) push('buyer_less_specific');
    else if (attr.type === 'enum' && attr.broader?.[norm(i)]?.includes(norm(r))) push('item_less_specific');
    else if (attr.type === 'text' && startsWithSizes(String(i), String(r))) push('buyer_less_specific');
    else if (attr.type === 'text' && startsWithSizes(String(r), String(i))) push('item_less_specific');
    else push('conflict');
  }
  return out;
}
