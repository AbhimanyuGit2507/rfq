import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { LlmService } from '../../src/modules/llm/llm.service.js';
import { TASK_NAMES, TASK_SCHEMAS, type TaskName } from '../../src/modules/llm/llm.types.js';
import { WIRE_SCHEMAS, fromWire } from '../../src/modules/llm/wire-schemas.js';
import { testEnv } from './env.js';

type Json = Record<string, unknown>;

/** What the workspace used in the last 24 hours. */
let used = { calls: 0, usd: 0 };
/** Null: nobody has set a plan, which is a pilot without an end. */
let plan: object | null = null;
const rows: Json[] = [];
const tenancy = {
  withTenant: async (_t: string, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      $queryRaw: async () => [used],
      billingSubscription: { findFirst: async () => plan },
      llmCall: { create: async ({ data }: { data: Json }) => rows.push(data), count: async () => 0 },
    }),
};
const storage = { putObject: async () => undefined };
const chain = { hset: () => chain, expire: () => chain, incrbyfloat: () => chain, exec: async () => [] };
const redis = { getClient: () => ({ get: async () => null, hget: async () => null, set: async () => 'OK', multi: () => chain }) };
const alarms = { raise: async () => undefined };
const platform = { getWorkspace: async () => ({ name: 'Bolt Barn' }) };

function service(env: Record<string, string | undefined>) {
  loadConfig(testEnv(env));
  return new LlmService(tenancy as never, storage as never, redis as never, alarms as never, platform as never);
}

const ANTHROPIC = { LLM_PRIMARY_PROVIDER: 'anthropic', LLM_PRIMARY_API_KEY: 'key' };

function anthropicReply(body: Json) {
  return new Response(
    JSON.stringify({ stop_reason: 'end_turn', usage: { input_tokens: 1_000_000, output_tokens: 100_000 }, ...body }),
    { status: 200 },
  );
}
const text = (value: unknown) => ({
  content: [
    { type: 'thinking', thinking: '', signature: 's' },
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
  ],
});
const LINES = {
  lines: [
    {
      lineNo: 1,
      page: 1,
      rawText: '24 ea hex bolt',
      qty: '24',
      uomRaw: 'ea',
      partNumberRaw: null,
      descriptionRaw: 'hex bolt',
      attributes: [{ key: 'grade', value: '8' }],
    },
  ],
};

let calls: Array<{ url: string; body: Json; headers: Record<string, string> }>;
let replies: Response[];

beforeEach(() => {
  rows.length = 0;
  calls = [];
  replies = [];
  vi.stubGlobal('fetch', async (url: string, init: { body: string; headers: Record<string, string> }) => {
    calls.push({ url, body: JSON.parse(init.body) as Json, headers: init.headers });
    const next = replies.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  });
});
afterEach(() => vi.unstubAllGlobals());

const run = (svc: LlmService, task: TaskName, input: unknown = {}, images?: string[]) =>
  svc.run<Json>(task, input, { tenantId: 't', rfqId: 'r', imagesBase64: images });

describe('the daily limit of a workspace', () => {
  afterEach(() => {
    used = { calls: 0, usd: 0 };
    plan = null;
  });

  it.each([{ calls: 5_000, usd: 0 }, { calls: 1, usd: 50 }])('stops at %j before anything is sent', async (reached) => {
    used = reached;
    await expect(run(service(ANTHROPIC), 'classify')).rejects.toThrow(/Today’s limit/);
    expect(calls).toHaveLength(0);
  });

  it('spends nothing once the plan has ended', async () => {
    plan = { status: 'cancelled', current_period_end: new Date(0), grace_until: null, reading_factor: 1 };
    await expect(run(service(ANTHROPIC), 'classify')).rejects.toThrow(/plan/i);
    expect(calls).toHaveLength(0);
  });
});

describe('prompts and wire schemas', () => {
  it.each(TASK_NAMES)('%s has a versioned prompt that states its output fields', (task) => {
    const file = path.resolve('src/modules/llm/prompts', task, 'v1.md');
    const prompt = fs.readFileSync(fs.existsSync(file) ? file : path.resolve('backend', file), 'utf8');
    expect(prompt).toContain(`TASK:${task}`);
    expect(prompt).toMatch(/untrusted|only (as )?data/i);
    for (const key of Object.keys((WIRE_SCHEMAS[task] as { properties: Json }).properties)) {
      expect(prompt).toContain(`"${key}"`);
    }
  });

  it.each(TASK_NAMES)('%s wire schema is strict at every object', (task) => {
    const visit = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      const n = node as Json;
      if (n.type === 'object') {
        expect(n.additionalProperties).toBe(false);
        expect(n.required).toEqual(Object.keys(n.properties as Json));
      }
      for (const banned of ['nullable', 'minimum', 'maximum', 'oneOf']) expect(n).not.toHaveProperty(banned);
      Object.values(n).forEach(visit);
    };
    visit(WIRE_SCHEMAS[task]);
  });

  it('turns key/value lists back into the records the pipeline uses', () => {
    const parsed = TASK_SCHEMAS.extract_lines.parse(fromWire('extract_lines', LINES)) as typeof LINES;
    expect(parsed.lines[0]!.attributes).toEqual({ grade: '8' });
    const cols = fromWire('map_columns', { attributes: [{ key: 'length', column: 4 }] }) as Json;
    expect(cols.attributes).toEqual({ length: 4 });
  });
});

describe('Anthropic requests', () => {
  it('sends a strict schema, explicit effort and enough output room, and no sampling settings', async () => {
    replies = [anthropicReply(text(LINES))];
    const res = await run(service(ANTHROPIC), 'extract_lines', { body: 'x' });
    const { body, headers } = calls[0]!;
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(body.model).toBe('claude-sonnet-5-6');
    expect(body.max_tokens).toBeGreaterThanOrEqual(16000);
    expect(body).not.toHaveProperty('temperature');
    expect(body.output_config).toEqual({
      effort: 'medium',
      format: { type: 'json_schema', schema: WIRE_SCHEMAS.extract_lines },
    });
    expect((body.messages as Json[]).map((m) => m.role)).toEqual(['user']);
    expect(res.outcome).toBe('ok');
    // 1M input at $2 + 0.1M output at $10
    expect(res.costUsd).toBe('3.000000');
  });

  it('routes small tasks to the small model and honours per-task overrides', async () => {
    const classify = { requests: [{ intent: 'NOISE', confidence: 1, attachmentIds: [], summary: 's' }] };
    replies = [anthropicReply(text(classify)), anthropicReply(text(LINES)), anthropicReply(text(classify))];
    const svc = service({
      ...ANTHROPIC,
      LLM_TASK_MODELS: 'extract_lines=claude-opus-5-6',
      LLM_TASK_EFFORT: 'extract_lines=high',
    });
    const small = await run(svc, 'classify');
    await run(svc, 'extract_lines');
    expect(calls[0]!.body.model).toBe('claude-haiku-5-5');
    expect((calls[0]!.body.output_config as Json).effort).toBe('low');
    // Over 100K prompt tokens the small model has a higher rate: 1M x $0.50 + 0.1M x $2.50
    expect(small.costUsd).toBe('0.750000');
    expect(calls[1]!.body.model).toBe('claude-opus-5-6');
    expect((calls[1]!.body.output_config as Json).effort).toBe('high');

    await run(service({ ...ANTHROPIC, LLM_PRIMARY_MODEL: 'claude-sonnet-5-6' }), 'classify');
    expect(calls[2]!.body.model).toBe('claude-sonnet-5-6');
  });

  it.each(['max_tokens', 'refusal', 'schema_enforcement_failed'])(
    'treats stop_reason %s as a failure even when the text parses',
    async (stop) => {
      replies = [anthropicReply({ ...text(LINES), stop_reason: stop })];
      await expect(run(service(ANTHROPIC), 'extract_lines')).rejects.toThrow(new RegExp(stop));
      expect(calls).toHaveLength(1);
      expect(rows.at(-1)).toMatchObject({ outcome: 'failed', provider: 'anthropic' });
    },
  );

  it('fails when the response has no text rather than assuming an empty object', async () => {
    replies = [anthropicReply({ content: [] })];
    await expect(run(service(ANTHROPIC), 'extract_lines')).rejects.toThrow(/no text/i);
  });

  it('keeps the page images on the repair call', async () => {
    const bad = { ...LINES, lines: [{ ...LINES.lines[0], qty: 'two dozen' }] };
    const header = {
      customerHints: { companyName: null, accountNumber: null },
      contact: { name: null, email: null, phone: null },
      shipTo: { raw: null },
      requestedDate: null,
      requestedDateRaw: null,
      buyerReference: null,
      quoteReference: null,
      notes: null,
    };
    replies = [anthropicReply(text({ ...bad, header })), anthropicReply(text({ ...LINES, header }))];
    const res = await run(service(ANTHROPIC), 'read_scan', { pages: [1] }, ['aW1n']);
    expect(res.outcome).toBe('schema_repaired');
    for (const call of calls) {
      const content = (call.body.messages as Array<{ content: Json[] }>)[0]!.content;
      expect(content.filter((c) => c.type === 'image')).toHaveLength(1);
    }
  });

  it('repairs text that is not JSON instead of giving up on the first reply', async () => {
    replies = [anthropicReply(text('not json')), anthropicReply(text(LINES))];
    expect((await run(service(ANTHROPIC), 'extract_lines')).outcome).toBe('schema_repaired');
  });
});

describe('fallback', () => {
  it('never answers from mock when the real provider fails', async () => {
    replies = [new Response('{}', { status: 529 })];
    await expect(run(service(ANTHROPIC), 'extract_lines', { body: '24 ea bolt' })).rejects.toThrow(/529/);
  });

  it('uses the second real provider when one is configured', async () => {
    replies = [
      new Response('{}', { status: 500 }),
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(LINES) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      ),
    ];
    const res = await run(
      service({ ...ANTHROPIC, LLM_FALLBACK_PROVIDER: 'openai', LLM_FALLBACK_API_KEY: 'k2' }),
      'extract_lines',
    );
    expect(res).toMatchObject({ provider: 'openai', outcome: 'fallback' });
    expect(calls[1]!.body.response_format).toMatchObject({
      type: 'json_schema',
      json_schema: { strict: true, schema: WIRE_SCHEMAS.extract_lines },
    });
  });

  it('fails an OpenAI answer that was cut off or refused', async () => {
    const env = { LLM_PRIMARY_PROVIDER: 'openai', LLM_PRIMARY_API_KEY: 'k' };
    const reply = (finish: string, message: Json) =>
      new Response(JSON.stringify({ choices: [{ finish_reason: finish, message }] }));
    replies = [reply('length', { content: JSON.stringify(LINES) })];
    await expect(run(service(env), 'extract_lines')).rejects.toThrow(/length/);
    replies = [reply('stop', { content: null, refusal: 'no' })];
    await expect(run(service(env), 'extract_lines')).rejects.toThrow(/refus/);
  });
});

describe('groq', () => {
  const GROQ = { LLM_PRIMARY_PROVIDER: 'groq', LLM_PRIMARY_API_KEY: 'k' };
  const reply = () =>
    new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(LINES) } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  const busy = (seconds: string) => new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429, headers: { 'retry-after': seconds } });

  it('is asked for the exact answer format, with a model for each kind of task', async () => {
    replies = [reply(), reply()];
    const res = await run(service(GROQ), 'extract_lines');
    expect(res).toMatchObject({ provider: 'groq', model: 'openai/gpt-oss-120b', outcome: 'ok' });
    expect(calls[0]).toMatchObject({
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: { Authorization: 'Bearer k' },
      body: { reasoning_effort: 'medium', response_format: { json_schema: { strict: true, schema: WIRE_SCHEMAS.extract_lines } } },
    });
    // Only this one can see a picture.
    expect((await run(service(GROQ), 'read_scan', {}, ['aW1n'])).model).toBe('qwen/qwen3.8-27b');
  });

  it('waits when it is told to, but not for hours', async () => {
    replies = [busy('0.01'), reply()];
    expect((await run(service(GROQ), 'extract_lines')).outcome).toBe('ok');
    expect(calls).toHaveLength(2);
    replies = [busy('3600')];
    await expect(run(service(GROQ), 'extract_lines')).rejects.toThrow(/429.*slow down/);
  });
});

describe('mock provider', () => {
  it('returns no lines for a scan it cannot read', async () => {
    const res = await run(service({}), 'read_scan', { pages: [1] }, ['aW1n']);
    expect(res.output.lines).toEqual([]);
  });

  it('does not invent a price or lead time for a vendor reply', async () => {
    const requestLines = [
      { lineRef: '1', description: 'bolt', uom: 'EA' },
      { lineRef: '2', description: 'nut', uom: 'EA' },
    ];
    const none = await run(service({}), 'parse_vendor_reply', { body: 'We will get back to you', requestLines });
    expect(none.output.lines).toEqual([]);
    const one = await run(service({}), 'parse_vendor_reply', {
      body: 'We can supply at $1.20 EA',
      requestLines: requestLines.slice(0, 1),
    });
    expect(one.output.lines).toMatchObject([{ lineRef: '1', unitPrice: '1.20', leadTimeDays: null }]);
    // One price for two different items is not a price for the second one.
    const ambiguous = await run(service({}), 'parse_vendor_reply', { body: '$1.20 each', requestLines });
    expect(ambiguous.output.lines).toHaveLength(0);
    const both = await run(service({}), 'parse_vendor_reply', { body: 'bolt $1.20\nnut $0.30, 5 days', requestLines });
    expect(both.output.lines).toMatchObject([
      { lineRef: '1', unitPrice: '1.20', leadTimeDays: null },
      { lineRef: '2', unitPrice: '0.30', leadTimeDays: 5 },
    ]);
  });

  it('leaves the quantity empty when the line does not state one', async () => {
    const res = await run(service({}), 'extract_lines', { body: 'hex bolt 1/2-13 grade 8' });
    expect(res.output.lines).toMatchObject([{ qty: null, rawText: 'hex bolt 1/2-13 grade 8' }]);
  });
});
