import { Injectable } from '@nestjs/common';
import { ParsedDocument, ParsedDocumentSchema } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { FinalError } from './final-error.js';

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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetch(`${this.baseUrl}/healthz`, { signal: controller.signal });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }

  async parseAttachment(params: {
    attachmentId: string;
    url: string;
    filename: string;
    mimeType: string;
  }): Promise<ParsedDocument> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await fetch(`${this.baseUrl}/v1/parse`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 413 || res.status === 422) {
          throw new FinalError(`The attachment “${params.filename}” is damaged, protected or too large to read.`);
        }
        throw new Error(`Sidecar /v1/parse failed: HTTP ${res.status}`);
      }
      const json = await res.json();
      return ParsedDocumentSchema.parse(json);
    } finally {
      clearTimeout(timer);
    }
  }

  async renderPages(params: {
    url: string;
    pages: number[];
    dpi?: number;
    uploadUrls?: Record<string, string>;
  }): Promise<Array<{ page: number; bytes: number; pngBase64?: string }>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await fetch(`${this.baseUrl}/v1/render-pages`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ ...params, dpi: params.dpi ?? 200 }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Sidecar /v1/render-pages failed: HTTP ${res.status}`);
      }
      return (await res.json()) as Array<{ page: number; bytes: number; pngBase64?: string }>;
    } finally {
      clearTimeout(timer);
    }
  }

  async ocrLayout(params: {
    url: string;
    pages: number[];
  }): Promise<{ blocks: Array<{ page: number; text: string; bbox: [number, number, number, number] }> }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    try {
      const res = await fetch(`${this.baseUrl}/v1/ocr`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Sidecar /v1/ocr failed: HTTP ${res.status}`);
      }
      return (await res.json()) as {
        blocks: Array<{ page: number; text: string; bbox: [number, number, number, number] }>;
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async renderQuotePdf(params: {
    model: Record<string, unknown>;
    uploadUrl?: string;
  }): Promise<{ sha256: string; bytes: number; pages: number; templateVersion: string; pdfBase64?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const res = await fetch(`${this.baseUrl}/v1/render/quote-pdf`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(params),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Sidecar /v1/render/quote-pdf failed: HTTP ${res.status}`);
      }
      return (await res.json()) as {
        sha256: string;
        bytes: number;
        pages: number;
        templateVersion: string;
        pdfBase64?: string;
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

