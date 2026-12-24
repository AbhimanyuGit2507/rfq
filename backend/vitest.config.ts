import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Unit tests: no containers, no network. Integration tests have their own config. */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/unit/**/*.test.ts', 'src/**/*.test.ts'],
  },
});
