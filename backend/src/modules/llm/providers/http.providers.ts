import { LlmProviderAdapter, ProviderInvokeResult } from '../llm.types.js';

export class OpenAiLlmProvider implements LlmProviderAdapter {
  readonly name = 'openai';

  constructor(private readonly apiKey: string) {}

  async invoke(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imagesBase64?: string[];
    timeoutMs: number;
  }): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('OpenAI API key not configured');
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: params.userPrompt }];
    for (const b64 of params.imagesBase64 ?? []) {
      content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: params.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: params.systemPrompt },
            { role: 'user', content },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`OpenAI HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices: Array<{ message: { content: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const inTok = data.usage?.prompt_tokens ?? 0;
      const outTok = data.usage?.completion_tokens ?? 0;
      const cost = ((inTok * 0.15 + outTok * 0.6) / 1_000_000).toFixed(6);
      return {
        rawText: data.choices[0]?.message.content ?? '{}',
        inputTokens: inTok,
        outputTokens: outTok,
        costUsd: cost,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export class AnthropicLlmProvider implements LlmProviderAdapter {
  readonly name = 'anthropic';

  constructor(private readonly apiKey: string) {}

  async invoke(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imagesBase64?: string[];
    timeoutMs: number;
  }): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('Anthropic API key not configured');
    const content: Array<Record<string, unknown>> = [];
    for (const b64 of params.imagesBase64 ?? []) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: b64 },
      });
    }
    content.push({ type: 'text', text: params.userPrompt });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: params.model,
          max_tokens: 4096,
          temperature: 0,
          system: params.systemPrompt,
          messages: [{ role: 'user', content }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Anthropic HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        content: Array<{ text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const inTok = data.usage?.input_tokens ?? 0;
      const outTok = data.usage?.output_tokens ?? 0;
      const cost = ((inTok * 0.25 + outTok * 1.25) / 1_000_000).toFixed(6);
      return {
        rawText: data.content[0]?.text ?? '{}',
        inputTokens: inTok,
        outputTokens: outTok,
        costUsd: cost,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export class GeminiLlmProvider implements LlmProviderAdapter {
  readonly name = 'gemini';

  constructor(private readonly apiKey: string) {}

  async invoke(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imagesBase64?: string[];
    timeoutMs: number;
  }): Promise<ProviderInvokeResult> {
    if (!this.apiKey) throw new Error('Gemini API key not configured');
    const parts: Array<Record<string, unknown>> = [{ text: `${params.systemPrompt}\n\n${params.userPrompt}` }];
    for (const b64 of params.imagesBase64 ?? []) {
      parts.push({ inline_data: { mime_type: 'image/png', data: b64 } });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { temperature: 0, responseMimeType: 'application/json' },
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok) {
        throw new Error(`Gemini HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      const inTok = data.usageMetadata?.promptTokenCount ?? 0;
      const outTok = data.usageMetadata?.candidatesTokenCount ?? 0;
      const cost = ((inTok * 0.1 + outTok * 0.4) / 1_000_000).toFixed(6);
      return {
        rawText: data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}',
        inputTokens: inTok,
        outputTokens: outTok,
        costUsd: cost,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

