import path from 'node:path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** About how many seconds the slowest files take. The others take about 15. */
const SECONDS: Record<string, number> = {
  trades: 220,
  'untidy-distributor': 185,
  money: 155,
  'quickbooks-distributor': 140,
  assistant: 115,
  distributor: 110,
  'large-catalog': 70,
  'edge-cases': 60,
  learning: 50,
  'order-corrections': 40,
  accuracy: 35,
};

/** Gives each file, the slowest first, to the shard with the least to do. Vitest's own way put most slow ones into one shard. */
class EvenShards extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const load = new Array<number>(count).fill(0);
    return files
      .map((file) => ({ file, seconds: SECONDS[path.basename(file.moduleId, '.integration.test.ts')] ?? 15 }))
      .sort((a, b) => b.seconds - a.seconds || (a.file.moduleId < b.file.moduleId ? -1 : 1))
      .filter(({ seconds }) => {
        const shard = load.indexOf(Math.min(...load));
        load[shard]! += seconds;
        return shard === index - 1;
      })
      .map(({ file }) => file);
  }
}

export default defineConfig({
  plugins: [
    swc.vite({
      module: { type: 'es6' },
    }),
  ],
  test: {
    include: ['test/**/*.integration.test.ts'],
    fileParallelism: false,
    sequence: { sequencer: EvenShards },
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
