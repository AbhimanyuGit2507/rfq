import { Injectable } from '@nestjs/common';
import { ParsedDocument, ParsedDocumentSchema } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { storableValue } from '../../common/storable.js';
import { FinalError } from './final-error.js';

/** An answer was cut off, unlike a service that is not there at all. */
const brokenOff = (err: unknown): boolean =>
  err instanceof TypeError && ['UND_ERR_SOCKET', 'ECONNRESET'].includes((err.cause as { code?: string } | undefined)?.code ?? '');

@Injectable()
export class SidecarClient {
  private get baseUrl(): string {
    return getConfig().SIDECAR_URL.replace(/\/$/, '');
  }

  private get headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Internal-Key': getConfig().INTERNAL_API_KEY,
    };
  }

  async health(): Promise<{ ok: boolean }> {
    try {
      return { ok: (await fetch(`${this.baseUrl}/healthz`, { signal: AbortSignal.timeout(5_000) })).ok };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Every call only reads what it is sent, so one that lost its connection is simply made again: the
   * service closes connections it has not used for a while, sometimes just as the next call goes out.
   */
  private async call(path: string, body: object, timeoutMs: number): Promise<Response> {
    const ask = () =>
      fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    return ask().catch((err: unknown) => {
      if (err instanceof TypeError) return ask();
      throw err;
    });
  }

  async parseAttachment(params: { attachmentId: string; url: string; filename: string; mimeType: string }): Promise<ParsedDocument> {
    const res = await this.call('/v1/parse', params, 120_000).catch((err: unknown) => {
      // The reader went away twice in the middle of this file, so the file is the reason. Trying it eleven
      // times would stop the reader for everybody else each time.
      if (brokenOff(err)) throw new FinalError(`The attachment “${params.filename}” could not be read.`);
      throw err;
    });
    if (res.status === 413 || res.status === 422) {
      throw new FinalError(`The attachment “${params.filename}” is damaged, protected or too large to read.`);
    }
    if (!res.ok) throw new Error(`Sidecar /v1/parse failed: HTTP ${res.status}`);
    // Files hold characters that cannot be stored more often than emails do.
    return ParsedDocumentSchema.parse(JSON.parse(await res.text(), storableValue));
  }

  async renderPages(params: { url: string; pages: number[]; dpi?: number; uploadUrls?: Record<string, string> }) {
    const res = await this.call('/v1/render-pages', { ...params, dpi: params.dpi ?? 200 }, 120_000);
    if (res.status === 413 || res.status === 422) throw new FinalError('Its scanned pages are damaged or too large to read.');
    if (!res.ok) throw new Error(`Sidecar /v1/render-pages failed: HTTP ${res.status}`);
    return (await res.json()) as Array<{ page: number; bytes: number; pngBase64?: string }>;
  }

  async ocrLayout(params: { url: string; pages: number[] }) {
    const res = await this.call('/v1/ocr', params, 120_000);
    if (!res.ok) throw new Error(`Sidecar /v1/ocr failed: HTTP ${res.status}`);
    return (await res.json()) as { blocks: Array<{ page: number; text: string; bbox: [number, number, number, number] }> };
  }

  async renderQuotePdf(params: { model: Record<string, unknown>; uploadUrl?: string }) {
    const res = await this.call('/v1/render/quote-pdf', params, 60_000);
    if (!res.ok) throw new Error(`Sidecar /v1/render/quote-pdf failed: HTTP ${res.status}`);
    return (await res.json()) as { sha256: string; bytes: number; pages: number; templateVersion: string; pdfBase64?: string };
  }

  /** How well each item fits its line, for putting suggestions in order and nothing else. */
  async likeness(lines: Array<{ text: string; items: string[] }>): Promise<number[][]> {
    const res = await this.call('/v1/likeness', { lines }, 15_000);
    if (!res.ok) throw new Error(`Sidecar /v1/likeness failed: HTTP ${res.status}`);
    return ((await res.json()) as { scores: number[][] }).scores;
  }

  /** What each text means, as numbers that lie close together for texts about the same thing. */
  async meaning(kind: 'line' | 'item', texts: string[], timeoutMs: number): Promise<{ model: string; vectors: number[][] }> {
    const res = await this.call('/v1/meaning', { kind, texts }, timeoutMs);
    if (!res.ok) throw new Error(`Sidecar /v1/meaning failed: HTTP ${res.status}`);
    return (await res.json()) as { model: string; vectors: number[][] };
  }
}
