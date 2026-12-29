/** The model reads about a hundred words. What tells items apart stands at the front. */
export const ITEM_TEXT = 400;

export const itemText = (i: { name: string; description: string | null }) =>
  (!i.description ? i.name : i.description.includes(i.name) ? i.description : `${i.name} ${i.description}`).slice(0, ITEM_TEXT);

/**
 * The best suggestion first: half by the small model that reads the line and an item side by side, half by how near
 * the item is in meaning. Each puts items first that the other gets wrong.
 */
export function inOrder<T extends { catalogItemId: string }>(items: readonly T[], likeness: readonly number[], meaningPlace: ReadonlyMap<string, number | undefined>): T[] {
  const placed = (by: (item: T, i: number) => number) => {
    const sorted = items.map((item, i) => ({ item, value: by(item, i) })).sort((a, b) => a.value - b.value);
    // Equal ones share a place, so that what is not known orders nothing.
    return new Map(sorted.map(({ item, value }) => [item, sorted.findIndex((s) => s.value === value)]));
  };
  const alike = placed((_, i) => -likeness[i]!);
  const meant = placed((item) => meaningPlace.get(item.catalogItemId) ?? Number.MAX_SAFE_INTEGER);
  const score = (item: T) => 1 / (10 + alike.get(item)!) + 1 / (10 + meant.get(item)!);
  return [...items].sort((a, b) => score(b) - score(a));
}
