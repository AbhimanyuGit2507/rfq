const FORWARDED = /^\s*(?:fw|fwd|tr|wg)\s*:/i;
const POINTS_DOWN = /\b(?:below|forward(?:ed|ing)?|underneath|trail(?:ing)?)\b/i;
const ASKS = /\b(?:please|pls|can|could|would|need|want)\b[^.\n]*\b(?:quote|price|pricing|bid)\b|\b(?:quote|price)\s+(?:this|these|it|them)\b/i;
const PHONE = /(?:\+?\d{1,2}[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]\d{4}\b|\b\d{3}[-. ]\d{4}\b/g;

/** How many lines the "On … wrote:" above a quoted message takes; mail programs wrap it. 0 when it is not one. */
function attributionLines(lines: string[], at: number): number {
  if (/^-{4,}\s*Original Message\s*-{4,}$/i.test(lines[at]!.trim())) return 1;
  if (!/^On\s/i.test(lines[at]!.trim())) return 0;
  for (let n = 1; n <= 3 && at + n <= lines.length; n++) {
    if (/\bwrote:$/i.test(lines[at + n - 1]!.trim())) return n;
  }
  return 0;
}

/**
 * What a message adds, without the thread it answers and the signature. A forwarded request keeps
 * everything, because there the quoted part is the request. So does a message that only asks for a
 * price or points at "the items below": reading an old line again is seen, a lost line is not.
 */
export function newText(subject: string | null, body: string): string {
  const lines = body.split(/\r?\n/);
  const unquoted = () => lines.map((l) => l.replace(/^(?:\s*>)+ ?/, '')).join('\n').trim();
  if (FORWARDED.test(subject ?? '')) return unquoted();

  const kept: string[] = [];
  let quoted = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const attribution = attributionLines(lines, i);
    if (attribution > 0) {
      quoted = true;
      // Marked with ">", so what is written under or between the quoted lines can be told apart.
      const marked = lines.slice(i + attribution).some((l) => l.trim().startsWith('>'));
      if (!marked || kept.join('').trim() === '') break;
      i += attribution - 1;
      continue;
    }
    // Some people underline a heading with two dashes. A signature follows something that was said.
    if (/^--\s*$/.test(line) && kept.some((l) => /\d/.test(l))) break;
    if (line.trim().startsWith('>')) {
      quoted = true;
      continue;
    }
    kept.push(line);
  }
  const text = kept.join('\n').trim();
  const onlyAsks = ASKS.test(text) && !/\d/.test(text.replace(PHONE, ''));
  return quoted && (text === '' || POINTS_DOWN.test(text) || onlyAsks) ? unquoted() : text;
}
