/**
 * Holds every number of an answer against what the look-ups gave back. A model can copy a figure wrong or make one up,
 * and nobody would see it from the sentence. Rounding is fine: 1,234.56 may be called $1,235 or $1.2K.
 */
const NUMBER = /(?<![\w.])[-−]?\$?\d[\d,]*(?:\.\d+)?(?:\s?(?:%|[KkMm](?![A-Za-z])|million|thousand))?/g;
const DAY = /^\d{4}-\d{2}-\d{2}/;

export class KnownNumbers {
  private readonly values = new Set<number>();
  /** Names such as Q-2026-000012 or HCS-050-175, whose digits are not amounts. */
  private readonly names = new Set<string>();

  addText(text: string): void {
    for (const m of text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) this.addNumber(Number(m.replace(/,/g, '')));
    for (const w of text.match(/[\w./#-]*\d[\w./#"-]*/g) ?? []) this.names.add(plain(w));
  }

  addNumber(n: number): void {
    if (Number.isFinite(n)) this.values.add(Math.abs(n));
  }

  /** Everything in a result, with the length of its lists: "four quotes" is right when four came back. */
  add(value: unknown): void {
    if (typeof value === 'number') this.addNumber(value);
    else if (typeof value === 'string') {
      if (/^-?\d+(\.\d+)?$/.test(value)) this.addNumber(Number(value));
      this.addText(value);
      if (DAY.test(value)) for (const part of value.slice(0, 10).split('-')) this.addNumber(Number(part));
    } else if (Array.isArray(value)) {
      this.addNumber(value.length);
      for (const v of value) this.add(v);
    } else if (value && typeof value === 'object') for (const v of Object.values(value)) this.add(v);
  }

  has(written: string): boolean {
    const text = written.replace(/[$,\s−-]/g, '');
    const digits = text.match(/^\d+(?:\.(\d+))?/);
    if (!digits) return true;
    const unit = /k$|thousand$/i.test(text) ? 1_000 : /m$|million$/i.test(text) ? 1_000_000 : 1;
    const isShare = text.endsWith('%');
    const n = Number(digits[0]);
    const slack = (0.5 * 10 ** -(digits[1]?.length ?? 0) + 1e-9) * unit;
    for (const v of this.values) {
      if (Math.abs(v - n * unit) <= (unit === 1 && !digits[1] && Number.isInteger(v) ? 1e-9 : slack)) return true;
      // Shares are kept as 0.25 and said as 25%.
      if (isShare && Math.abs(v * 100 - n) <= slack) return true;
    }
    return false;
  }

  /** The numbers of an answer that come from nowhere, as they are written there. */
  unknownIn(answer: string): string[] {
    const text = answer
      // The numbering of a list.
      .replace(/^\s*\d{1,2}[.)]\s/gm, ' ')
      .replace(/[\w./#-]*[A-Za-z][\w./#-]*-[\w./#"-]*\d[\w./#"-]*|\b\d{4}-\d{2}-\d{2}\b/g, (w) => (this.names.has(plain(w)) ? ' ' : w));
    return [...new Set((text.match(NUMBER) ?? []).map((n) => n.trim()).filter((n) => !this.has(n)))];
  }
}

const plain = (word: string) => word.toLowerCase().replace(/[.,;:"]+$/, '');

/** Works out + - * / and brackets, so that a model never has to. Null for anything else. */
export function calculate(expression: string): number | null {
  if (/\d\s+\d/.test(expression)) return null;
  const tokens = expression.replace(/[$,\s]/g, '').match(/\d+(?:\.\d+)?|[-+*/()]/g) ?? [];
  if (tokens.join('') !== expression.replace(/[$,\s]/g, '') || tokens.length === 0 || tokens.length > 200) return null;
  let at = 0;
  const factor = (): number => {
    const t = tokens[at++];
    if (t === '-') return -factor();
    if (t === '(') {
      const v = sum();
      return tokens[at++] === ')' ? v : NaN;
    }
    return t !== undefined && /^\d/.test(t) ? Number(t) : NaN;
  };
  const product = (): number => {
    let v = factor();
    while (tokens[at] === '*' || tokens[at] === '/') v = tokens[at++] === '*' ? v * factor() : v / factor();
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (tokens[at] === '+' || tokens[at] === '-') v = tokens[at++] === '+' ? v + product() : v - product();
    return v;
  };
  const v = sum();
  return at === tokens.length && Number.isFinite(v) ? Number(v.toFixed(6)) : null;
}
