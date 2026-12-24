import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { testEnv } from './env.js';

describe('model provider configuration', () => {
  it('allows the mock provider outside production', () => {
    const cfg = loadConfig(testEnv());
    expect(cfg.LLM_PRIMARY_PROVIDER).toBe('mock');
    expect(cfg.LLM_FALLBACK_PROVIDER).toBe('none');
  });

  it('refuses the mock provider in production, whether explicit or by default', () => {
    expect(() => loadConfig(testEnv({ NODE_ENV: 'production' }))).toThrow(/LLM_PRIMARY_PROVIDER/);
    expect(() =>
      loadConfig(testEnv({ NODE_ENV: 'production', LLM_PRIMARY_PROVIDER: 'mock' })),
    ).toThrow(/LLM_PRIMARY_PROVIDER/);
  });

  it('refuses to fall back from a real provider to mock', () => {
    expect(() =>
      loadConfig(
        testEnv({
          LLM_PRIMARY_PROVIDER: 'anthropic',
          LLM_PRIMARY_API_KEY: 'key',
          LLM_FALLBACK_PROVIDER: 'mock',
        }),
      ),
    ).toThrow(/LLM_FALLBACK_PROVIDER/);
  });

  it('refuses a real provider without a key', () => {
    expect(() => loadConfig(testEnv({ LLM_PRIMARY_PROVIDER: 'anthropic' }))).toThrow(/LLM_PRIMARY_API_KEY/);
    expect(() =>
      loadConfig(
        testEnv({
          LLM_PRIMARY_PROVIDER: 'openai',
          LLM_PRIMARY_API_KEY: 'key',
          LLM_FALLBACK_PROVIDER: 'anthropic',
        }),
      ),
    ).toThrow(/LLM_FALLBACK_API_KEY/);
  });

  it('accepts a real provider in production with no fallback', () => {
    const cfg = loadConfig(
      testEnv({
        NODE_ENV: 'production',
        LLM_PRIMARY_PROVIDER: 'anthropic',
        LLM_PRIMARY_API_KEY: 'key',
        LLM_FALLBACK_PROVIDER: '',
      }),
    );
    expect(cfg.LLM_FALLBACK_PROVIDER).toBe('none');
  });

  it('rejects an unknown task name or effort in the per-task settings', () => {
    expect(() => loadConfig(testEnv({ LLM_TASK_MODELS: 'clasify=some-model' }))).toThrow(/LLM_TASK_MODELS/);
    expect(() => loadConfig(testEnv({ LLM_TASK_EFFORT: 'classify=huge' }))).toThrow(/LLM_TASK_EFFORT/);
    expect(loadConfig(testEnv({ LLM_TASK_MODELS: 'classify=a, read_scan=b' })).LLM_TASK_MODELS).toEqual({
      classify: 'a',
      read_scan: 'b',
    });
  });
});

describe('values from .env.example', () => {
  const example = Object.fromEntries(
    readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8')
      .split('\n')
      .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => [m[1]!, m[2]!.trim()] as const),
  );
  const live = { NODE_ENV: 'production', LLM_PRIMARY_PROVIDER: 'anthropic', LLM_PRIMARY_API_KEY: 'key' };

  it.each([
    'DATABASE_URL',
    'DATABASE_MIGRATE_URL',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    'TOKEN_ENCRYPTION_KEY',
    'SESSION_SECRET',
    'INTERNAL_API_KEY',
    'INBOUND_MAIL_WEBHOOK_SECRET',
  ])('refuses the published %s in production only', (key) => {
    expect(example[key]).toBeTruthy();
    expect(() => loadConfig(testEnv({ [key]: example[key] }))).not.toThrow();
    expect(() => loadConfig(testEnv({ ...live, [key]: example[key] }))).toThrow(new RegExp(key));
  });
});
