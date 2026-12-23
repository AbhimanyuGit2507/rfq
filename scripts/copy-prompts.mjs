// The compiler only emits .ts files; the prompts are read from disk next to the compiled service.
import fs from 'node:fs';
import path from 'node:path';

const backend = path.resolve(import.meta.dirname, '../backend');
const target = path.join(backend, 'dist/modules/llm/prompts');
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(path.join(backend, 'src/modules/llm/prompts'), target, { recursive: true });
