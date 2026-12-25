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

/** The lines as they follow each other in the text. As given, if one of them is not in it word for word. */
export function inOrderWritten<T extends { rawText: string }>(text: string, lines: T[]): T[] {
  const plain = (s: string) => s.replace(/\s+/g, ' ').trim();
  const body = plain(text);
  const placed = lines.map((line) => ({ line, at: plain(line.rawText) ? body.indexOf(plain(line.rawText)) : -1 }));
  return placed.some((p) => p.at < 0) ? lines : placed.sort((a, b) => a.at - b.at).map((p) => p.line);
}

const unescaped = (value: unknown) => (typeof value === 'string' ? value.replace(/\\+(?=["'])/g, '') : value);

/** A line the model read, without the backslashes some models leave in front of an inch mark: `3\" pipe`. */
export function asWritten<T extends { attributes: Record<string, unknown> }>(line: T): T {
  const all = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, unescaped(v)]));
  return { ...all(line), attributes: all(line.attributes) } as T;
}
