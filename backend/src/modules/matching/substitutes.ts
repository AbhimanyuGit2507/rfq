import { compareAttributes, LoadedVerticalPack } from '@cd/vertical-packs';

const words = (v: string) => v.replaceAll('_', ' ');

/**
 * Whether one item can stand in for another. Anything that decides if it fits (size, thread,
 * head) must be the same; every other difference is named for the rep to judge. Returns null
 * when it cannot stand in, and the differences (possibly none) when it can.
 */
export function substituteDifferences(
  pack: LoadedVerticalPack,
  original: Record<string, unknown>,
  candidate: Record<string, unknown>,
  names?: [string, string],
): string[] | null {
  if (names) {
    const [a, b] = names.map((n) => pack.unread(n).filter((w) => pack.spec.variant_words.includes(w)).sort().join());
    if (a !== b) return null;
  }
  const fit = new Set(pack.spec.attributes.filter((a) => a.fit).map((a) => a.key));
  const primary = new Set(pack.spec.attributes.filter((a) => a.primary).map((a) => a.key));
  const evidence = compareAttributes(pack.spec, original, candidate);
  // An item whose size could not be read cannot be shown to fit; a matching voltage alone says little.
  if (!evidence.some((e) => primary.has(e.attribute) && e.state === 'match')) return null;

  const differences: string[] = [];
  for (const e of evidence) {
    if (e.state === 'match') continue;
    if (fit.has(e.attribute)) return null;
    const name = words(e.attribute);
    if (e.state === 'missing_on_item') differences.push(`${name} not listed`);
    else if (e.state === 'not_stated') differences.push(`adds ${name} ${words(e.item!)}`);
    else differences.push(`${name} ${words(e.item!)} instead of ${words(e.requested!)}`);
  }
  return differences;
}
