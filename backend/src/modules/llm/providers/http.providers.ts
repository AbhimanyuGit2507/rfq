import {
  LlmProviderAdapter,
  LlmResponseError,
  ProviderInvokeParams,
  ProviderInvokeResult,
} from '../llm.types.js';
import { costUsd } from '../model-routing.js';

async function postJson<T>(
  label: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    // The provider's error type and message only; request content is never logged.
    const detail = (await res.json().catch(() => null)) as {
      error?: { type?: string; message?: string };
    } | null;
    const reason = [detail?.error?.type, detail?.error?.message].filter(Boolean).join(': ').slice(0, 300);
    throw new Error(`${label} HTTP ${res.status}${reason ? ` ${reason}` : ''}`);
  }
  return (await res.json()) as T;
}

function finish(
  label: string,
  params: ProviderInvokeParams,
  usage: { input?: number; output?: number },
  failure: string | null,
  text: string | null | undefined,
): ProviderInvokeResult {
  const inputTokens = usage.input ?? 0;
  const outputTokens = usage.output ?? 0;
  const spent = { inputTokens, outputTokens, costUsd: costUsd(params.model, inputTokens, outputTokens) };
  if (failure) throw new LlmResponseError(`${label} stopped without a usable answer: ${failure}`, spent);
  if (!text?.trim()) throw new LlmResponseError(`${label} returned no text`, spent);
  return { rawText: text, ...spent };
}

export class OpenAiLlmProvider implements LlmProviderAdapter {
  readonly name = 'openai';

  constructor(private readonly apiKey: string) {}

  async invoke(params: ProviderInvokeParams): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('OpenAI API key not configured');
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: params.userPrompt }];
    for (const b64 of params.imagesBase64 ?? []) {
      content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } });
    }
    const data = await postJson<{
      choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }>(
      'OpenAI',
      'https://api.openai.com/v1/chat/completions',
      { Authorization: `Bearer ${this.apiKey}` },
      {
        model: params.model,
        temperature: 0,
        max_completion_tokens: params.maxOutputTokens,
        response_format: {
          type: 'json_schema',
          json_schema: { name: params.schemaName, strict: true, schema: params.schema },
        },
        messages: [
          { role: 'system', content: params.systemPrompt },
          { role: 'user', content },
        ],
      },
      params.timeoutMs,
    );
    const choice = data.choices?.[0];
    const failure = choice?.message?.refusal
      ? 'refusal'
      : choice?.finish_reason && choice.finish_reason !== 'stop'
        ? choice.finish_reason
        : null;
    return finish(
      'OpenAI',
      params,
      { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens },
      failure,
      choice?.message?.content,
    );
  }
}

export class AnthropicLlmProvider implements LlmProviderAdapter {
  readonly name = 'anthropic';

  constructor(private readonly apiKey: string) {}

  async invoke(params: ProviderInvokeParams): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('Anthropic API key not configured');
    const content: Array<Record<string, unknown>> = (params.imagesBase64 ?? []).map((data) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data },
    }));
    content.push({ type: 'text', text: params.userPrompt });

    const data = await postJson<{
      content?: Array<{ type: string; text?: string }>;
      stop_reason?: string | null;
      stop_details?: { category?: string | null } | null;
      usage?: { input_tokens?: number; output_tokens?: number };
    }>(
      'Anthropic',
      'https://api.anthropic.com/v1/messages',
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: params.model,
        // Reasoning tokens count toward this limit, so it is well above the expected answer size.
        max_tokens: params.maxOutputTokens,
        output_config: {
          effort: params.effort,
          format: { type: 'json_schema', schema: params.schema },
        },
        system: params.systemPrompt,
        messages: [{ role: 'user', content }],
      },
      params.timeoutMs,
    );
    // Only end_turn carries a complete answer: max_tokens, refusal and
    // schema_enforcement_failed can all come with text that happens to parse.
    const category = data.stop_details?.category;
    const failure =
      data.stop_reason === 'end_turn'
        ? null
        : `${data.stop_reason ?? 'missing stop_reason'}${category ? ` (${category})` : ''}`;
    return finish(
      'Anthropic',
      params,
      { input: data.usage?.input_tokens, output: data.usage?.output_tokens },
      failure,
      data.content?.filter((b) => b.type === 'text').at(-1)?.text,
    );
  }
}

export class GeminiLlmProvider implements LlmProviderAdapter {
  readonly name = 'gemini';

  constructor(private readonly apiKey: string) {}

  async invoke(params: ProviderInvokeParams): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('Gemini API key not configured');
    const parts: Array<Record<string, unknown>> = [{ text: params.userPrompt }];
    for (const b64 of params.imagesBase64 ?? []) {
      parts.push({ inline_data: { mime_type: 'image/png', data: b64 } });
    }
    const data = await postJson<{
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      promptFeedback?: { blockReason?: string };
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
    }>(
      'Gemini',
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(params.model)}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: params.maxOutputTokens,
          responseMimeType: 'application/json',
          responseJsonSchema: params.schema,
        },
      },
      params.timeoutMs,
    );
    const candidate = data.candidates?.[0];
    const failure =
      data.promptFeedback?.blockReason ??
      (candidate?.finishReason && candidate.finishReason !== 'STOP' ? candidate.finishReason : null);
    return finish(
      'Gemini',
      params,
      {
        input: data.usageMetadata?.promptTokenCount,
        output: (data.usageMetadata?.candidatesTokenCount ?? 0) + (data.usageMetadata?.thoughtsTokenCount ?? 0),
      },
      failure,
      candidate?.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join(''),
    );
  }
}
