/** Largest piece of text sent to the model in one call. */
export const MAX_TEXT_CHUNK = 12_000;

/**
 * Splits text into pieces of at most `max` characters without dropping anything. Pieces end at a
 * line break, so an item is never cut in half; only a single line longer than `max` is broken, at a
 * space where there is one.
 */
export function splitText(text: string, max = MAX_TEXT_CHUNK): string[] {
  const chunks: string[] = [];
  let current: string | null = null;
  const push = (piece: string) => {
    if (current === null) current = piece;
    else if (current.length + 1 + piece.length <= max) current += `\n${piece}`;
    else {
      chunks.push(current);
      current = piece;
    }
  };
  for (const line of text.split('\n')) {
    let rest = line;
    while (rest.length > max) {
      const space = rest.lastIndexOf(' ', max);
      const cut = space > 0 ? space : max;
      push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    push(rest);
  }
  if (current !== null) chunks.push(current);
  return chunks.filter((c) => c.trim().length > 0);
}
