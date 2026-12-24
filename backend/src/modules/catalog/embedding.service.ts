import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';

@Injectable()
export class EmbeddingService {
  /** Text overlap as a vector, worked out here. Search uses the same one, so the two always compare. */
  embedBatch(texts: string[], dimensions = getConfig().EMBEDDING_DIMENSIONS): number[][] {
    // The same words come back in item after item, so each is worked out once.
    const known = new Map<string, Buffer>();
    return texts.map((txt) => this.hashEmbed(txt, dimensions, known));
  }

  hashEmbed(text: string, dimensions = 1024, known = new Map<string, Buffer>()): number[] {
    const vec = new Float64Array(dimensions);
    const norm = text.toLowerCase().replace(/[^a-z0-9./"-]+/g, ' ').trim();
    const tokens = norm.split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      // Unigrams + character 3-grams so partial SKU/word overlap yields high cosine similarity
      const features = [tok];
      for (let i = 0; i <= tok.length - 3; i++) {
        features.push(tok.slice(i, i + 3));
      }
      for (const f of features) {
        let digest = known.get(f);
        if (!digest) known.set(f, (digest = crypto.createHash('sha256').update(f).digest()));
        const idx1 = digest.readUInt16BE(0) % dimensions;
        const idx2 = digest.readUInt16BE(2) % dimensions;
        const sign1 = (digest[4]! & 1) === 0 ? 1 : -1;
        const sign2 = (digest[5]! & 1) === 0 ? 1 : -1;
        vec[idx1]! += sign1;
        vec[idx2]! += 0.5 * sign2;
      }
    }
    let normSq = 0;
    for (let i = 0; i < dimensions; i++) normSq += vec[i]! * vec[i]!;
    const mag = Math.sqrt(normSq) || 1;
    return Array.from(vec, (v) => Number((v / mag).toFixed(6)));
  }
}

export function formatPgVector(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

