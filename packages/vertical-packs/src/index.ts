import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'yaml';
import { compilePack, type LoadedVerticalPack } from './rules.js';
import { VerticalPackSchema } from './schema.js';

export * from './regions.js';
export * from './rules.js';
export * from './schema.js';
export { parseFastenerSize } from './fastener-size.js';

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
