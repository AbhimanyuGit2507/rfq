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
  const placed = lines.map((line) => ({ line, text: plain(line.rawText), at: -1 }));
  const taken: Array<[number, number]> = [];
  const searched = new Map<string, number>();
  // The longest first, and no place twice: "5 ea coupling" is also how "5 ea coupling die cast" begins.
  for (const p of [...placed].sort((a, b) => b.text.length - a.text.length)) {
    const first = p.text ? body.indexOf(p.text) : -1;
    if (first < 0) return lines;
    const end = p.text.length;
    let at = body.indexOf(p.text, searched.get(p.text) ?? first);
    while (at >= 0 && taken.some(([from, to]) => at < to && at + end > from)) at = body.indexOf(p.text, at + 1);
    searched.set(p.text, at < 0 ? body.length : at + end);
    // Two items read from the same words stay together.
    p.at = at < 0 ? first : at;
    taken.push([p.at, p.at + end]);
  }
  return placed.sort((a, b) => a.at - b.at).map((p) => p.line);
}

const unescaped = (value: unknown) => (typeof value === 'string' ? value.replace(/\\+(?=["'])/g, '') : value);

/** A line the model read, without the backslashes some models leave in front of an inch mark: `3\" pipe`. */
export function asWritten<T extends { attributes: Record<string, unknown> }>(line: T): T {
  const all = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, unescaped(v)]));
  return { ...all(line), attributes: all(line.attributes) } as T;
}
