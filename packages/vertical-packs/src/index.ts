import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { compilePack, type LoadedVerticalPack } from './rules.js';
import { generalWords } from './general.js';
import { VerticalPackSchema } from './schema.js';

export * from './regions.js';
export * from './rules.js';
export * from './schema.js';
export { parseFastenerSize } from './fastener-size.js';

/** One entry of the shared list of trade terms. */
export interface SharedTerm {
  /** Its usual name in one spelling, by which a company switches it off. */
  key: string;
  topic: string;
  wordings: string[];
}

/** What stands in `terms/`: a topic after `#`, and one entry a line with `=` between its wordings. */
export function parseTerms(text: string): SharedTerm[] {
  let topic = '';
  return text.split('\n').flatMap((line) => {
    if (line.startsWith('#')) topic = line.replace(/^#+\s*/, '').trim();
    const wordings = line.startsWith('#') ? [] : line.split('=').map((w) => w.trim()).filter(Boolean);
    return wordings.length > 1 ? [{ key: generalWords(wordings[0]!).join(' '), topic, wordings }] : [];
  });
}

let shared: SharedTerm[] | undefined;
/** Trade terms that every company starts with. */
export function sharedTerms(): readonly SharedTerm[] {
  const folder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'terms');
  shared ??= fs.readdirSync(folder).filter((f) => f.endsWith('.txt')).sort().flatMap((f) => parseTerms(fs.readFileSync(path.join(folder, f), 'utf8')));
  return shared;
}

/** `general` reads any product. The others add what one trade knows, such as threads and pressure classes. */
export const PACK_IDS = ['general', 'fasteners', 'pvf', 'electrical'] as const;
export const DEFAULT_PACK = 'general';

export function loadVerticalPackFromFile(filePath: string): LoadedVerticalPack {
  return compilePack(VerticalPackSchema.parse(yaml.parse(fs.readFileSync(filePath, 'utf8'))));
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
