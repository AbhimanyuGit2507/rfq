export function normId(s: string): string {
  return s
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s\-_./]/g, '');
}

export function normAliasText(s: string, noiseWords: readonly string[] = []): string {
  const noiseSet = new Set(noiseWords.map((w) => w.toLowerCase()));
  const cleaned = s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[″”]/g, '"')
    .replace(/[’']/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  if (noiseSet.size === 0) return cleaned;
  return cleaned
    .split(' ')
    .filter((w) => !noiseSet.has(w))
    .join(' ')
    .trim();
}

export function normEmail(s: string): string {
  return s.trim().toLowerCase();
}

export function sanitiseTsTokens(text: string): string[] {
  const cleaned = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9./"-]+/g, ' ')
    .trim();
  const rawTokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''))
    // One digit can be the whole size: a 3" tee.
    .filter((t) => t.length >= 2 || /^\d$/.test(t));
  // Strip any remaining tsquery operator chars
  return Array.from(new Set(rawTokens.map((t) => t.replace(/[&|!():*<>\\']/g, '')).filter(Boolean)));
}


/** Attributes read from the text again, except those a person or another source set. */
export function mergeSpecs(stored: unknown, extracted: Record<string, unknown>): Record<string, unknown> {
  const { _src, ...values } = (stored ?? {}) as Record<string, unknown> & { _src?: Record<string, string> };
  const out: Record<string, unknown> = { ...extracted };
  const src: Record<string, string> = Object.fromEntries(Object.keys(extracted).map((k) => [k, 'regex']));
  for (const [key, from] of Object.entries(_src ?? {})) {
    if (from !== 'regex' && values[key] !== undefined) {
      out[key] = values[key];
      src[key] = from;
    }
  }
  return { ...out, _src: src };
}
