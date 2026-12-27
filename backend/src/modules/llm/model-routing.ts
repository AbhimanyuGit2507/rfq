import type { AppConfig, LlmEffort } from '../../common/config.js';
import type { TaskName } from './llm.types.js';

/** Short, high-volume tasks with a small answer; everything else needs the stronger model. */
const LIGHT_TASKS: ReadonlySet<TaskName> = new Set(['classify', 'map_columns', 'draft_followup_opener']);

export function modelFor(kind: string, task: TaskName, configured: string): string {
  if (configured) return configured;
  switch (kind) {
    case 'anthropic':
      return LIGHT_TASKS.has(task) ? 'claude-haiku-5-5' : 'claude-sonnet-5-6';
    case 'openai':
      return 'gpt-4o-mini';
    case 'groq':
      // The only one of these that takes a picture is Qwen.
      if (task === 'read_scan') return 'qwen/qwen3.8-27b';
      return LIGHT_TASKS.has(task) ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b';
    case 'mock':
      return 'mock';
    default:
      throw new Error(`No default model for provider ${kind}`);
  }
}

export function effortFor(task: TaskName, cfg: AppConfig): LlmEffort {
  return cfg.LLM_TASK_EFFORT[task] ?? (LIGHT_TASKS.has(task) ? 'low' : 'medium');
}

interface Rate {
  /** USD per million tokens. */
  input: number;
  output: number;
  /** Higher rates that apply to the whole request above this prompt size. */
  long?: { over: number; input: number; output: number };
}

/** List prices, checked December 2026. Models not listed are logged with no cost rather than a guess, and count at DEAREST towards the limit. */
const RATES: Record<string, Rate> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, long: { over: 100_000, input: 0.5, output: 2.5 } },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-opus-5-6': { input: 4, output: 20 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'openai/gpt-oss-120b': { input: 0.33, output: 0.71 },
  'openai/gpt-oss-20b': { input: 0.17, output: 0.36 },
  'qwen/qwen3.8-27b': { input: 0.8, output: 4 },
  // From January 2027. Until then half of it.
  'gemini-3.8-flash': { input: 1.5, output: 7.5 },
  'gemini-3.6-flash': { input: 1.5, output: 7.5 },
};

/** What a model without a known price is taken to cost, so that the daily limit still holds. */
export const DEAREST: Rate = {
  input: Math.max(...Object.values(RATES).map((r) => r.input)),
  output: Math.max(...Object.values(RATES).map((r) => r.output)),
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): string | null {
  const rate = RATES[model];
  if (!rate) return null;
  const { input, output } = rate.long && inputTokens > rate.long.over ? rate.long : rate;
  return ((inputTokens * input + outputTokens * output) / 1_000_000).toFixed(6);
}
