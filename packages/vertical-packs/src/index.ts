export * from './regions.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Decimal from 'decimal.js';
import yaml from 'yaml';
import { z } from 'zod';

const AttributeSchema = z.discriminatedUnion('type', [
  z.object({
    key: z.string(),
    type: z.literal('length'),
    base_unit: z.string(),
    tolerance: z.string(),
    reliability: z.enum(['high', 'medium', 'low']),
  }),
  z.object({
    key: z.string(),
    type: z.literal('text'),
    normalise: z.string().optional(),
    reliability: z.enum(['high', 'medium', 'low']),
  }),
  z.object({
    key: z.string(),
    type: z.literal('enum'),
    values: z.array(z.string()),
    synonyms: z.record(z.string(), z.string()).optional(),
    reliability: z.enum(['high', 'medium', 'low']),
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

  return {
    spec: parsed,
    extract(text: string): Record<string, unknown> {
      const attrs: Record<string, unknown> = {};
      const lower = text.toLowerCase();

      for (const ex of compiledExtractors) {
        const m = ex.re.exec(text);
        if (m && m.groups) {
          for (const [k, tmpl] of Object.entries(ex.emits)) {
            let val = tmpl;
            for (const [gk, gv] of Object.entries(m.groups)) {
              val = val.replaceAll(`{${gk}}`, gv ?? '');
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

      const tokens = lower.split(/[^a-z0-9_-]+/).filter(Boolean);
      for (const attr of parsed.attributes) {
        if (attr.type !== 'enum' || attrs[attr.key] !== undefined) continue;
        for (const tok of tokens) {
          if (attr.values.includes(tok)) {
            attrs[attr.key] = tok;
            break;
          }
          if (attr.synonyms && attr.synonyms[tok]) {
            attrs[attr.key] = attr.synonyms[tok];
            break;
          }
        }
      }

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

