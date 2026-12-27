import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { type AppConfig, getConfig } from '../../common/config.js';
import { storableValue } from '../../common/storable.js';
import { assistantUsed, planEnded, planRow, readingUsed } from '../billing/plan.service.js';
import { OperatorAlarms } from '../operator/alarms.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { FinalError, LimitReachedError, PlanEndedError } from '../understanding/final-error.js';
import {
  LlmProviderAdapter,
  LlmResponseError,
  ProviderInvokeResult,
  TASK_NAMES,
  TASK_SCHEMAS,
  TaskName,
} from './llm.types.js';
import { DEAREST, effortFor, modelFor } from './model-routing.js';
import { AnthropicLlmProvider, GeminiLlmProvider, GroqLlmProvider, OpenAiLlmProvider } from './providers/http.providers.js';
import { MockLlmProvider } from './providers/mock.provider.js';
import { addSpending, totalLimitReached } from './spending.js';
import { WIRE_SCHEMAS, fromWire } from './wire-schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROMPT_VERSION = 'v1';
const MAX_OUTPUT_TOKENS = 16_000;

type Outcome = 'ok' | 'schema_repaired' | 'fallback';
type Usage = Pick<ProviderInvokeResult, 'inputTokens' | 'outputTokens' | 'costUsd'>;

/** The key is wrong or blocked, or the account has no credit left. */
const REFUSED = /HTTP (?:401|402|403)\b|insufficient_quota|credit balance/i;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return trimmed;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd === null || b.costUsd === null ? null : (Number(a.costUsd) + Number(b.costUsd)).toFixed(6),
  };
}

const NO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, costUsd: '0.000000' };

function makeProvider(kind: string, apiKey: string): LlmProviderAdapter | null {
  switch (kind) {
    case 'openai':
      return new OpenAiLlmProvider(apiKey);
    case 'anthropic':
      return new AnthropicLlmProvider(apiKey);
    case 'gemini':
      return new GeminiLlmProvider(apiKey);
    case 'groq':
      return new GroqLlmProvider(apiKey);
    case 'mock':
      return new MockLlmProvider();
    default:
      return null;
  }
}

@Injectable()
export class LlmService {
  private readonly cfg: AppConfig;
  private readonly primary: LlmProviderAdapter;
  private readonly fallback: LlmProviderAdapter | null;
  private readonly prompts = new Map<string, string>();

  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly redis: RedisService,
    private readonly alarms: OperatorAlarms,
    private readonly platform: PlatformService,
  ) {
    this.cfg = getConfig();
    this.primary = makeProvider(this.cfg.LLM_PRIMARY_PROVIDER, this.cfg.LLM_PRIMARY_API_KEY)!;
    this.fallback = makeProvider(this.cfg.LLM_FALLBACK_PROVIDER, this.cfg.LLM_FALLBACK_API_KEY);
    // Fail at startup, not on the first customer email, if a prompt was left out of the build.
    for (const task of TASK_NAMES) this.loadPromptTemplate(task);
  }

  private loadPromptTemplate(task: TaskName, version = DEFAULT_PROMPT_VERSION): string {
    const key = `${task}/${version}`;
    let prompt = this.prompts.get(key);
    if (prompt === undefined) {
      const promptPath = path.join(__dirname, 'prompts', task, `${version}.md`);
      if (!fs.existsSync(promptPath)) throw new Error(`Missing prompt file for ${key}: ${promptPath}`);
      prompt = fs.readFileSync(promptPath, 'utf8');
      this.prompts.set(key, prompt);
    }
    return prompt;
  }

  async run<T>(
    task: TaskName,
    input: unknown,
    opts: { tenantId: string; rfqId?: string; imagesBase64?: string[]; promptVersion?: string },
  ): Promise<{
    output: T;
    provider: string;
    model: string;
    promptVersion: string;
    latencyMs: number;
    costUsd: string | null;
    outcome: Outcome;
  }> {
    const promptVersion = opts.promptVersion ?? DEFAULT_PROMPT_VERSION;
    const systemPrompt = this.loadPromptTemplate(task, promptVersion);
    const userPrompt = `INPUT_JSON:\n${JSON.stringify(input)}`;
    const schema = TASK_SCHEMAS[task] as z.ZodType<T>;

    const parse = (raw: string): { data: T } | { problem: string } => {
      let json: unknown;
      try {
        json = JSON.parse(stripJsonFences(raw), storableValue);
      } catch (err) {
        return { problem: `Not valid JSON: ${(err as Error).message}` };
      }
      const result = schema.safeParse(fromWire(task, json));
      return result.success ? { data: result.data } : { problem: JSON.stringify(result.error.issues) };
    };

    // Reading a long document takes many calls. When one of them fails, the others are not paid for again.
    const before = opts.rfqId
      ? { key: `ai:done:${opts.rfqId}`, field: sha256([task, promptVersion, systemPrompt, userPrompt, ...(opts.imagesBase64 ?? [])].join('\u0000')) }
      : null;
    const kept = before && (await this.redis.getClient().hget(before.key, before.field));
    if (kept) {
      const parsed = await this.storage.getObjectBuffer(kept).then((b) => parse(b.toString('utf8')), () => null);
      if (parsed && 'data' in parsed) {
        return { output: parsed.data, provider: 'kept', model: 'kept', promptVersion, latencyMs: 0, costUsd: '0', outcome: 'ok' };
      }
    }
    await this.refuseOverLimit(opts.tenantId, task, opts.rfqId);

    const attempt = async (adapter: LlmProviderAdapter, model: string, isFallback: boolean) => {
      const started = Date.now();
      let usage = NO_USAGE;
      const invoke = async (prompt: string) => {
        try {
          const res = await adapter.invoke({
            model,
            systemPrompt,
            userPrompt: prompt,
            imagesBase64: opts.imagesBase64,
            timeoutMs: task === 'read_scan' ? 240_000 : 120_000,
            schemaName: task,
            schema: WIRE_SCHEMAS[task],
            effort: effortFor(task, this.cfg),
            maxOutputTokens: MAX_OUTPUT_TOKENS,
          });
          usage = addUsage(usage, res);
          return res.rawText;
        } catch (err) {
          if (err instanceof LlmResponseError) usage = addUsage(usage, err.usage);
          throw err;
        }
      };

      try {
        let rawText = await invoke(userPrompt);
        let parsed = parse(rawText);
        const repaired = 'problem' in parsed;
        if ('problem' in parsed) {
          // One repair call with validation errors (§26.1); the page images go with it.
          rawText = await invoke(
            `${userPrompt}\n\nPREVIOUS_INVALID_OUTPUT:\n${rawText}\n\nVALIDATION_ERRORS:\n${parsed.problem}\nReturn the full corrected JSON.`,
          );
          parsed = parse(rawText);
          if ('problem' in parsed) throw new Error(`Schema validation failed after repair: ${parsed.problem}`);
        }
        const outcome: Outcome = isFallback ? 'fallback' : repaired ? 'schema_repaired' : 'ok';
        const latencyMs = Date.now() - started;
        // An answer of the assistant is part of a conversation, which its owner can delete. No copy of it is kept.
        const responseKey = task === 'assistant' ? null : `llm/${opts.tenantId}/${crypto.randomUUID()}.json`;
        try {
          if (responseKey) await this.storage.putObject(responseKey, rawText, 'application/json');
          if (responseKey && before) await this.redis.getClient().multi().hset(before.key, before.field, responseKey).expire(before.key, 2 * 86_400).exec();
        } catch {
          // The raw response is a debugging aid; losing it must not lose the answer.
        }
        await this.logCall(task, opts, promptVersion, adapter.name, model, usage, latencyMs, outcome, responseKey);
        return { output: parsed.data, provider: adapter.name, model, promptVersion, latencyMs, costUsd: usage.costUsd, outcome };
      } catch (err) {
        // Nobody notices a key that was revoked or an account without credit until mail stays unread.
        if (err instanceof Error && REFUSED.test(err.message)) await this.redis.getClient().set('ai:refused', err.message.slice(0, 200), 'EX', 3600).catch(() => undefined);
        await this.logCall(
          task, opts, promptVersion, adapter.name, model, usage, Date.now() - started, 'failed', null,
        ).catch(() => undefined);
        throw err;
      }
    };

    try {
      const model = this.cfg.LLM_TASK_MODELS[task] ?? modelFor(this.cfg.LLM_PRIMARY_PROVIDER, task, this.cfg.LLM_PRIMARY_MODEL);
      return await attempt(this.primary, model, false);
    } catch (primaryError) {
      if (!this.fallback) throw primaryError;
      const model = modelFor(this.cfg.LLM_FALLBACK_PROVIDER, task, this.cfg.LLM_FALLBACK_MODEL);
      return attempt(this.fallback, model, true);
    }
  }

  /** The request was read to the end. Reading it once more is then a new reading. */
  async finished(rfqId: string): Promise<void> {
    await this.redis.getClient().del(`ai:done:${rfqId}`);
  }

  private async refuseOverLimit(tenantId: string, task: TaskName, rfqId?: string): Promise<void> {
    const { ended, used, calls } = await this.tenancy.withTenant(tenantId, async (tx) => ({
      ended: await planEnded(tx),
      calls: rfqId ? await tx.llmCall.count({ where: { rfq_id: rfqId, created_at: { gt: new Date(Date.now() - 86_400_000) } } }) : 0,
      used: await (task === 'assistant' ? assistantUsed : readingUsed)(tx, (await planRow(tx)).reading_factor, this.cfg),
    }));
    if (ended) throw new PlanEndedError();
    const all = await totalLimitReached(this.redis);
    if (all) {
      await this.alarms.raise('ai-total', 'The daily AI limit of the whole installation is used up', [
        `Today’s AI calls of all customers together cost about ${this.cfg.LLM_TOTAL_DAILY_USD_LIMIT} dollars. New requests are kept and read tomorrow.`,
        'If that is real work, raise LLM_TOTAL_DAILY_USD_LIMIT and restart. The panel shows which customer used the most.',
      ], 'This email comes at most once a day.');
    }
    if ((all || used >= 1) && task === 'assistant') throw new FinalError('Your company has asked the assistant as much as it can today. It answers again tomorrow.');
    if (used >= 1 && !all) {
      const name = (await this.platform.getWorkspace(tenantId))?.name ?? tenantId;
      await this.alarms.raise(`ai-limit:${tenantId}`, `${name} has used up today’s limit for reading`, [
        'New requests are kept, and read by themselves as soon as there is room again, within a day at most.',
        'Look at what came in. If it is real work, raise the reading factor on the customer’s page in the panel.',
      ], 'This email comes at most once a day for each customer.');
    }
    if (all || used >= 1) throw new LimitReachedError();
    if (calls >= this.cfg.LLM_REQUEST_CALL_LIMIT) {
      throw new FinalError('This request is too long to be read in one go. Split the file, or enter the items by hand.');
    }
  }

  private async logCall(
    task: TaskName,
    opts: { tenantId: string; rfqId?: string },
    promptVersion: string,
    provider: string,
    model: string,
    usage: Usage,
    latencyMs: number,
    outcome: Outcome | 'failed',
    responseKey: string | null,
  ): Promise<void> {
    const cost = usage.costUsd === null ? (usage.inputTokens * DEAREST.input + usage.outputTokens * DEAREST.output) / 1_000_000 : Number(usage.costUsd);
    await addSpending(this.redis, cost);
    await this.tenancy.withTenant(opts.tenantId, (tx) =>
      tx.llmCall.create({
        data: {
          tenant_id: opts.tenantId,
          rfq_id: opts.rfqId ?? null,
          task,
          provider,
          model,
          prompt_version: promptVersion,
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          cost_usd: usage.costUsd,
          latency_ms: latencyMs,
          outcome,
          response_key: responseKey,
        },
      }),
    );
  }
}
