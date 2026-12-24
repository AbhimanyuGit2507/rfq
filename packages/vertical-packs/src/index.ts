export * from './regions.js';
export * from './compare.js';
export { parseFastenerSize } from './fastener-size.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Decimal from 'decimal.js';
import yaml from 'yaml';
import { z } from 'zod';
import { foldSizeText, parseFastenerSize } from './fastener-size.js';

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
  abbreviations: z.record(z.string(), z.string()).default({}),
  equivalences: z.array(z.tuple([z.string(), z.string()])).default([]),
  uom_synonyms: z.record(z.string(), z.string()).default({}),
});
export type VerticalPackSpec = z.infer<typeof VerticalPackSchema>;

export interface LoadedVerticalPack {
  spec: VerticalPackSpec;
  extract(text: string): Record<string, unknown>;
  cleanQueryText(text: string): string;
}

function parseFractionOrDecimal(raw: string): Decimal | null {
  const s = raw.trim();
  const mixed = s.match(/^(\d+)\s+(\d+)\/(\d+)$/);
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
    return [{ key: a.key, phrases, maxWords, broader: a.broader ?? {}, collect: a.collect ?? false }];
  });

  return {
    spec: parsed,
    extract(text: string): Record<string, unknown> {
      const attrs: Record<string, unknown> = {};
      const lower = foldSizeText(text).toLowerCase();

      for (const ex of compiledExtractors) {
        const m = ex.re.exec(text);
        if (m && m.groups) {
          for (const [k, tmpl] of Object.entries(ex.emits)) {
            let val = tmpl;
            for (const [gk, gv] of Object.entries(m.groups)) {
              // "1 1/2" inside a line is one size, written 1-1/2. At the very start it could as well be
              // a quantity of 1, so it is left as written and matches no size by itself.
              const size = m.index > 0 ? (gv ?? '').replace(/^(\d+) +(?=\d+\/)/, '$1-') : (gv ?? '');
              val = val.replaceAll(`{${gk}}`, size);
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
        for (const [k, v] of Object.entries(parseFastenerSize(text))) attrs[k] ??= v;
      }

      const tokens = lower.split(/[^a-z0-9_.-]+/).map((t) => t.replace(/^[.-]+|[.-]+$/g, '')).filter(Boolean);
      const ambiguous: string[] = [];
      for (const table of enumTables) {
        if (attrs[table.key] !== undefined) continue;
        const found = new Set<string>();
        for (let i = 0; i < tokens.length; ) {
          let hit: string | undefined;
          let width = Math.min(table.maxWords, tokens.length - i);
          for (; width > 0; width--) {
            hit = table.phrases.get(tokens.slice(i, i + width).join(' '));
            if (hit) break;
          }
          if (hit) found.add(hit);
          if (hit && !table.collect) break;
          i += Math.max(1, hit ? width : 1);
        }
        const specific = [...found].filter((v) => !table.broader[v]?.some((n) => found.has(n)));
        if (specific.length === 1) attrs[table.key] = specific[0];
        else if (specific.length > 1) ambiguous.push(table.key);
      }

      for (const rule of parsed.implications) {
        if (!rule.in.includes(String(attrs[rule.attribute]))) continue;
        for (const [k, v] of Object.entries(rule.set)) {
          // "A4 stainless": the grade says which stainless, so it sharpens the general word.
          const broader = parsed.attributes.find((a) => a.key === k);
          const general = broader?.type === 'enum' && broader.broader?.[String(attrs[k])]?.includes(v);
          if ((attrs[k] === undefined || general) && !ambiguous.includes(k)) attrs[k] = v;
        }
        for (const k of rule.drop) delete attrs[k];
      }
      if (ambiguous.length > 0) attrs._ambiguous = ambiguous;

      return attrs;
    },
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

