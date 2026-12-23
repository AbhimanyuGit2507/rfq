import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';

@Injectable()
export class EmbeddingService {
  async embedBatch(texts: string[], dimensions = getConfig().EMBEDDING_DIMENSIONS): Promise<number[][]> {
    if (texts.length === 0) return [];
    const cfg = getConfig();

    if (cfg.EMBEDDING_PROVIDER === 'openai' && cfg.LLM_PRIMARY_API_KEY) {
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.LLM_PRIMARY_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: cfg.EMBEDDING_MODEL,
          input: texts,
          dimensions,
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
        return json.data.map((d) => d.embedding);
      }
    }

    // Deterministic unit-normalized hash-projection vector for offline/CI & mock mode
    return texts.map((txt) => this.hashEmbed(txt, dimensions));
  }

  hashEmbed(text: string, dimensions = 1024): number[] {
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
        const digest = crypto.createHash('sha256').update(f).digest();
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

