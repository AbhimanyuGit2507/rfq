/** The rules that read a line and decide on an item. Nothing here touches a file or a server, so the public site runs them in the browser. */
import Decimal from 'decimal.js';
import type { VerticalPackSpec } from './schema.js';
import { generalWords } from './general.js';
import type { Terms } from './terms.js';
import { foldSizeText, readFastenerSize } from './fastener-size.js';

export type { VerticalPackSpec };
export * from './compare.js';
export * from './decision.js';
export * from './evidence.js';
export * from './general.js';
export * from './terms.js';

export interface LoadedVerticalPack {
  spec: VerticalPackSpec;
  extract(text: string): Record<string, unknown>;
  /** The words `extract` could make nothing of, in the order written. */
  unread(text: string): string[];
  cleanQueryText(text: string): string;
  /** Wordings that mean the same, where a company's are loaded with it. */
  terms?: Terms;
}

function parseFractionOrDecimal(raw: string): Decimal | null {
  const s = raw.trim();
  const mixed = s.match(/^(\d+)[- ]+(\d+)\/(\d+)$/);
  if (mixed) {
    return new Decimal(mixed[1]!).plus(new Decimal(mixed[2]!).div(new Decimal(mixed[3]!)));
  }
  const frac = s.match(/^(\d+)\/(\d+)$/);
  if (frac) {
    return new Decimal(frac[1]!).div(new Decimal(frac[2]!));
  }
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return new Decimal(s);
  }
  return null;
}

const EIGHTHS: Record<string, string> = { '.125': '1/8', '.25': '1/4', '.375': '3/8', '.5': '1/2', '.625': '5/8', '.75': '3/4', '.875': '7/8' };

/** `8" x 6"` and `8 X 6` are the same two sizes, 1.5 is 1-1/2, and a tee of 2 x 2 x 2 is a tee of 2. */
function sizes(raw: string, equalAreOne: number): string {
  const parts = raw
    .trim()
    .split(/(?<=\d)[\s-]*(?:"|in(?:ch(?:es)?)?\.?)?\s*x\s*(?=[\d.])/i)
    .map((p, i) => (i > 0 ? p.replace(/^(\d+)[- ]+(?=\d+\/)/, '$1-') : p))
    .map((p) => p.replace(/^(\d*)(\.\d+?)0*$/, (all, whole: string, part: string) => (EIGHTHS[part] ? [Number(whole) || '', EIGHTHS[part]].filter(Boolean).join('-') : all)));
  return new Set(parts).size === 1 && parts.length <= equalAreOne ? parts[0]! : parts.join(' x ');
}

export function normaliseLengthToBase(rawValueWithUnit: string, targetBaseUnit: string): number | string | null {
  const m = rawValueWithUnit.trim().match(/^(.+?)\s*(in|mm|cm|m|ft)$/i);
  if (!m) return rawValueWithUnit.trim();
  const num = parseFractionOrDecimal(m[1]!);
  if (!num) return rawValueWithUnit.trim();
  const unit = m[2]!.toLowerCase();
  const target = targetBaseUnit.toLowerCase();

  // Never equate metric and imperial by rounding (§13.4)
  const imperial = new Set(['in', 'ft']);
  const metric = new Set(['mm', 'cm', 'm']);
  if (imperial.has(unit) && metric.has(target)) {
    return `${num.toString()} ${unit}`;
  }
  if (metric.has(unit) && imperial.has(target)) {
    return `${num.toString()} ${unit}`;
  }

  let val = num;
  if (unit === 'ft' && target === 'in') val = val.mul(12);
  else if (unit === 'in' && target === 'ft') val = val.div(12);
  else if (unit === 'cm' && target === 'mm') val = val.mul(10);
  else if (unit === 'm' && target === 'mm') val = val.mul(1000);
  return Number(val.toFixed(4));
}

/** "Conduit with coupling" is two things, a "conduit coupling" is one. */
const JOINED = /[&+]|\bw\/|\b(?:with|and|plus|incl|includes|including|w)\b/;

/** Characters of a line that patterns look at. An item is named in fewer, and a stranger can send any text. */
const PATTERNS_READ = 600;
/** How often a line can say the same thing and still be read. */
const TIMES_SAID = 3;

export function compilePack(parsed: VerticalPackSpec): LoadedVerticalPack {
  const named = (regex: string) => regex.replace(/<<(\w+)>>/g, (_, name: string) => `(?:${parsed.patterns[name]})`);
  const compiledExtractors = parsed.extractors.map((ex) => ({ ...ex, re: new RegExp(named(ex.regex), 'gi') }));
  const shorthand = parsed.shorthand.map(([from, to]) => [new RegExp(named(from), 'gi'), to] as const);
  const inFull = (text: string) =>
    shorthand.length === 0 ? text : shorthand.reduce((t, [from, to]) => t.replace(from, to), text.slice(0, PATTERNS_READ)) + text.slice(PATTERNS_READ);
  const noiseSet = new Set(parsed.noise_words.map((w) => w.toLowerCase()));

  const enumTables = parsed.attributes.flatMap((a) => {
    if (a.type !== 'enum') return [];
    const phrases = new Map<string, string>();
    for (const v of a.values) phrases.set(v, v).set(v.replaceAll('_', ' '), v);
    for (const [k, v] of Object.entries(a.synonyms ?? {})) phrases.set(k.toLowerCase(), v);
    // ERP item lists put the noun first: "WASHER FLAT", "NUT HEX". Never with a digit in the phrase:
    // reversing "gr 2" would read the length and grade in "X 2 GR 5" as grade 2.
    for (const [k, v] of [...phrases]) {
      const reversed = k.split(' ').reverse().join(' ');
      if (/^[a-z]+ [a-z]+$/.test(k) && !phrases.has(reversed)) phrases.set(reversed, v);
    }
    const maxWords = Math.max(...[...phrases.keys()].map((k) => k.split(' ').length));
    return [{ key: a.key, phrases, maxWords, broader: a.broader ?? {}, collect: a.collect ?? false, combine: a.combine ?? false, weak: new Set(a.weak ?? []), notWithin: a.not_within }];
  });

  const fillers = new Set([...parsed.filler_words, ...Object.keys(parsed.uom_synonyms)].map((w) => w.toLowerCase()));

  /** What a pattern found says about an attribute. */
  const emitted = (key: string, tmpl: string, m: RegExpExecArray): string | number | null => {
    let val = tmpl;
    for (const [gk, gv] of Object.entries(m.groups!)) {
      // "1 1/2" inside a line is one size, written 1-1/2. At the very start it could as well be
      // a quantity of 1, so it is left as written and matches no size by itself.
      const size = m.index > 0 ? (gv ?? '').replace(/^(\d+)[- ]+(?=\d+\/)/, '$1-') : (gv ?? '');
      val = val.replaceAll(`{${gk}}`, sizes(size, parsed.equal_sizes_are_one));
    }
    const attrDef = parsed.attributes.find((a) => a.key === key);
    return attrDef?.type === 'length' ? normaliseLengthToBase(val, attrDef.base_unit) : val.trim().toLowerCase();
  };

  const read = (text: string): { attrs: Record<string, unknown>; unread: string[] } => {
    const attrs: Record<string, unknown> = {};
    const lower = inFull(foldSizeText(text)).toLowerCase();
    let rest = lower;

    for (const ex of compiledExtractors) {
      // What was read once is not read again as something else. What only repeats it, "12/3, 3 conductor", is read too.
      ex.re.lastIndex = 0;
      for (let n = 0; n < TIMES_SAID; n++) {
        const m = ex.re.exec(rest.slice(0, PATTERNS_READ));
        if (!m?.groups) break;
        const values = Object.entries(ex.emits).map(([k, tmpl]) => [k, emitted(k, tmpl, m)] as const);
        const known = values.filter(([k]) => attrs[k] !== undefined);
        if (known.length > 0 && !values.every(([k, v]) => attrs[k] === v)) continue;
        rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
        for (const [k, v] of values) if (v !== null) attrs[k] = v;
      }
    }

    if (parsed.size_parser === 'fastener') {
      const found = readFastenerSize(lower);
      for (const [k, v] of Object.entries(found.size)) attrs[k] ??= v;
      rest = [...rest].map((c, i) => (found.rest[i] === ' ' ? ' ' : c)).join('');
    }

    const tokens = [...lower.matchAll(/[a-z0-9_.-]+/g)].flatMap((m) => {
      const lead = m[0].match(/^[.-]*/)![0].length;
      const word = m[0].slice(lead).replace(/[.-]+$/, '');
      return word ? [{ word, at: m.index + lead, end: m.index + lead + word.length }] : [];
    });
    /** Token positions each attribute was read from. */
    const readBy = new Map<string, Set<number>>();
    const phraseTokens = new Map<string, Set<number>>();
    const ambiguous: string[] = [];
    for (const table of enumTables) {
      const used = new Set<number>();
      const inPhrase = new Set<number>();
      readBy.set(table.key, used);
      phraseTokens.set(table.key, inPhrase);
      const skip = table.notWithin ? phraseTokens.get(table.notWithin) : undefined;
      const found = new Set<string>();
      const known = attrs[table.key];
      const places: Array<{ value: string; from: number; to: number }> = [];
      for (let i = 0; i < tokens.length; ) {
        let hit: string | undefined;
        let width = Math.min(table.maxWords, tokens.length - i);
        for (; width > 0; width--) {
          hit = table.phrases.get(tokens.slice(i, i + width).map((t) => t.word).join(' '));
          if (hit) break;
        }
        if (skip?.has(i)) hit = undefined;
        // Only the first value counts where one is allowed; a second, different one was not read.
        const first = known ?? [...found][0];
        if (hit && (table.collect || first === undefined || first === hit)) {
          found.add(hit);
          places.push({ value: hit, from: tokens[i]!.at, to: tokens[i + width - 1]!.end });
          for (let n = i; n < i + width; n++) {
            used.add(n);
            if (width > 1) inPhrase.add(n);
          }
        }
        i += Math.max(1, hit ? width : 1);
      }
      if (known !== undefined) continue;
      const apart = places.some((a, n) => {
        const b = places[n + 1];
        return b && table.weak.has(a.value) !== table.weak.has(b.value) && JOINED.test(lower.slice(a.to, b.from));
      });
      const strong = apart ? [] : [...found].filter((v) => !table.weak.has(v));
      const specific = (strong.length > 0 ? strong : [...found]).filter((v) => !table.broader[v]?.some((n) => found.has(n)));
      if (specific.length === 1) attrs[table.key] = specific[0];
      else if (specific.length > 1 && table.combine) attrs[table.key] = specific.sort().join(' x ');
      else if (specific.length > 1) ambiguous.push(table.key);
    }

    const unread: string[] = [];
    for (const rule of parsed.implications) {
      if (!rule.in.includes(String(attrs[rule.attribute]))) continue;
      if (!Object.entries(rule.and).every(([k, values]) => values.includes(String(attrs[k])))) continue;
      for (const [k, v] of Object.entries(rule.set)) {
        // "A4 stainless": the grade says which stainless, so it sharpens the general word.
        const broader = parsed.attributes.find((a) => a.key === k);
        const general = broader?.type === 'enum' && broader.broader?.[String(attrs[k])]?.includes(v);
        if ((attrs[k] === undefined || general) && !ambiguous.includes(k)) attrs[k] = v;
      }
      for (const k of rule.drop) {
        // It was read, but it says nothing about this kind of product, so nobody will compare it.
        if (typeof attrs[k] === 'number') unread.push(String(attrs[k]));
        readBy.delete(k);
        delete attrs[k];
      }
    }
    if (ambiguous.length > 0) attrs._ambiguous = ambiguous;

    let end = -1;
    tokens.forEach(({ word, at }, i) => {
      const blanked = rest.slice(at, at + word.length).trim() === '';
      if (blanked || fillers.has(word) || [...readBy.values()].some((s) => s.has(i))) return;
      // "2-1/2" is cut at the slash above, but was written as one thing.
      if (end >= 0 && lower.slice(end, at) === '/') unread[unread.length - 1] += `/${word}`;
      else unread.push(word);
      end = at + word.length;
    });
    // "Retractable-blade" and "retractable blade" are the same two words.
    const apart = (w: string) => (/^[a-z]{3,}(?:-[a-z]{3,})+$/.test(w) && !parsed.variant_words.includes(w) ? w.split('-') : [w]);
    const words = unread.map((w) => parsed.abbreviations[w] ?? w).flatMap(apart).filter((w) => !fillers.has(w));
    const written = new Set(tokens.map((t) => parsed.abbreviations[t.word] ?? t.word));
    const implied = new Set(Object.entries(parsed.implied_words).flatMap(([w, says]) => (written.has(w) ? says : [])));
    return { attrs, unread: words.filter((w) => !implied.has(w)) };
  };

  return {
    spec: parsed,
    extract: (text) => read(text).attrs,
    unread: (text) => (parsed.any_product ? generalWords(text).filter((w) => !fillers.has(w)) : read(text).unread),
    cleanQueryText(text: string): string {
      const unified = inFull(text.normalize('NFKC'))
        .toLowerCase()
        .replace(/[″”]/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
      const words = unified.split(' ').filter((w) => !noiseSet.has(w));
      return words
        .map((w) => parsed.abbreviations[w] ?? w)
        .join(' ')
        .trim();
    },
  };
}
