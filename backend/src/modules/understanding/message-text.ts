const FORWARDED = /^\s*(?:fw|fwd|tr|wg)\s*:/i;
const POINTS_DOWN = /\b(?:below|forward(?:ed|ing)?|underneath|trail(?:ing)?)\b/i;

/**
 * What a message adds, without the thread it answers and the signature. A forwarded request keeps
 * everything, because there the quoted part is the request.
 */
export function newText(subject: string | null, body: string): string {
  const lines = body.split(/\r?\n/);
  const unquoted = () => lines.map((l) => l.replace(/^(?:\s*>)+ ?/, '')).join('\n').trim();
  if (FORWARDED.test(subject ?? '')) return unquoted();

  const kept: string[] = [];
  let quoted = false;
  for (const line of lines) {
    if (/^On .+ wrote:$/i.test(line.trim()) || /^-{4,}\s*Original Message\s*-{4,}$/i.test(line.trim())) {
      quoted = true;
      break;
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
  return quoted && (text === '' || (POINTS_DOWN.test(text) && !/\d/.test(text))) ? unquoted() : text;
}
