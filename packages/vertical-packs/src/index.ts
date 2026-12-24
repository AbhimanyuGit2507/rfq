export * from './regions.js';
export * from './compare.js';
export { parseFastenerSize } from './fastener-size.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Decimal from 'decimal.js';
import yaml from 'yaml';
import { z } from 'zod';
import { foldSizeText, readFastenerSize } from './fastener-size.js';

/**
 * `fit`: a substitute must have the same value, or it will not go where the original goes.
 * `primary`: the size itself; with no match on it there is no substitute.
 */
const AttributeSchema = z.discriminatedUnion('type', [
  z.object({
    key: z.string(),
    type: z.literal('length'),
    base_unit: z.string(),
    tolerance: z.string(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('text'),
    normalise: z.string().optional(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('enum'),
    values: z.array(z.string()),
    synonyms: z.record(z.string(), z.string()).optional(),
    /** General value -> the specific values it covers, e.g. stainless -> 304, 316. */
    broader: z.record(z.string(), z.array(z.string())).optional(),
    /** Collect every stated value; two that disagree are reported as ambiguous. */
    collect: z.boolean().optional(),
    /** Not read inside a longer phrase of this attribute: "nylon insert lock nut" is not made of nylon. */
    not_within: z.string().optional(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
]);

export const VerticalPackSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  attributes: z.array(AttributeSchema),
  extractors: z.array(
    z.object({
      name: z.string(),
      regex: z.string(),
      emits: z.record(z.string(), z.string()),
    }),
  ),
  size_parser: z.enum(['fastener']).optional(),
  /** When `if.attribute` is one of `if.in`, set or drop attributes that follow from it. */
  implications: z
    .array(
      z.object({
        attribute: z.string(),
        in: z.array(z.string()),
        set: z.record(z.string(), z.string()).default({}),
        drop: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  noise_words: z.array(z.string()).default([]),
  /** Words that never tell two items apart. Any other word that is not read goes to a person. */
  filler_words: z.array(z.string()).default([]),
  /** Words that make an item a special version. An item with one is never matched to a line without it. */
  variant_words: z.array(z.string()).default([]),
  abbreviations: z.record(z.string(), z.string()).default({}),
  /** What a word already says: a nipple is threaded on both ends. The words listed tell nothing more beside it. */
  implied_words: z.record(z.string(), z.array(z.string())).default({}),
  equivalences: z.array(z.tuple([z.string(), z.string()])).default([]),
  uom_synonyms: z.record(z.string(), z.string()).default({}),
});
export type VerticalPackSpec = z.infer<typeof VerticalPackSchema>;

export interface LoadedVerticalPack {
  spec: VerticalPackSpec;
  extract(text: string): Record<string, unknown>;
  /** The words `extract` could make nothing of, in the order written. */
  unread(text: string): string[];
  cleanQueryText(text: string): string;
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

/** `8" x 6"` and `8 X 6` are the same two sizes. */
function sizes(raw: string): string {
  const parts = raw.split(/(?<=\d)\s*(?:"|in(?:ch(?:es)?)?\.?)?\s*x\s*(?=[\d.])/i);
  return parts.length === 1 ? raw : parts.map((p, i) => (i > 0 ? p.replace(/^(\d+) +(?=\d+\/)/, '$1-') : p)).join(' x ');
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

export function loadVerticalPackFromFile(filePath: string): LoadedVerticalPack {
  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = VerticalPackSchema.parse(yaml.parse(raw));
  const compiledExtractors = parsed.extractors.map((ex) => ({
    ...ex,
    re: new RegExp(ex.regex, 'i'),
  }));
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
    return [{ key: a.key, phrases, maxWords, broader: a.broader ?? {}, collect: a.collect ?? false, notWithin: a.not_within }];
  });

  const fillers = new Set([...parsed.filler_words, ...Object.keys(parsed.uom_synonyms)].map((w) => w.toLowerCase()));

  const read = (text: string): { attrs: Record<string, unknown>; unread: string[] } => {
    const attrs: Record<string, unknown> = {};
    const folded = foldSizeText(text);
    const lower = folded.toLowerCase();
    let rest = lower;

    for (const ex of compiledExtractors) {
      const m = ex.re.exec(folded);
      if (m && m.groups) {
        rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
        for (const [k, tmpl] of Object.entries(ex.emits)) {
          let val = tmpl;
          for (const [gk, gv] of Object.entries(m.groups)) {
            // "1 1/2" inside a line is one size, written 1-1/2. At the very start it could as well be
            // a quantity of 1, so it is left as written and matches no size by itself.
            const size = m.index > 0 ? (gv ?? '').replace(/^(\d+) +(?=\d+\/)/, '$1-') : (gv ?? '');
            val = val.replaceAll(`{${gk}}`, sizes(size));
          }
          const attrDef = parsed.attributes.find((a) => a.key === k);
          if (attrDef?.type === 'length') {
            const norm = normaliseLengthToBase(val, attrDef.base_unit);
            if (norm !== null) attrs[k] = norm;
          } else {
            attrs[k] = val.trim().toLowerCase();
          }
        }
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
      return word ? [{ word, at: m.index + lead }] : [];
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
          for (let n = i; n < i + width; n++) {
            used.add(n);
            if (width > 1) inPhrase.add(n);
          }
        }
        i += Math.max(1, hit ? width : 1);
      }
      if (known !== undefined) continue;
      const specific = [...found].filter((v) => !table.broader[v]?.some((n) => found.has(n)));
      if (specific.length === 1) attrs[table.key] = specific[0];
      else if (specific.length > 1) ambiguous.push(table.key);
    }

    const unread: string[] = [];
    for (const rule of parsed.implications) {
      if (!rule.in.includes(String(attrs[rule.attribute]))) continue;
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
    const words = unread.map((w) => parsed.abbreviations[w] ?? w);
    const written = new Set(tokens.map((t) => parsed.abbreviations[t.word] ?? t.word));
    const implied = new Set(Object.entries(parsed.implied_words).flatMap(([w, says]) => (written.has(w) ? says : [])));
    return { attrs, unread: words.filter((w) => !implied.has(w)) };
  };

  return {
    spec: parsed,
    extract: (text) => read(text).attrs,
    unread: (text) => read(text).unread,
    cleanQueryText(text: string): string {
      const unified = text
        .normalize('NFKC')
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

export function loadDefaultPack(packId = 'fasteners'): LoadedVerticalPack {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(__dirname, '..', packId, 'pack.yaml'),
    path.resolve(__dirname, '..', '..', packId, 'pack.yaml'),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Vertical pack "${packId}" not found`);
  }
  return loadVerticalPackFromFile(found);
}

