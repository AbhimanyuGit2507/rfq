import { ConnCtx, ErpConnectorError } from './interface.js';

const BASE_URL = 'https://api.conductor.is/v1/quickbooks-desktop';
const PAGE_LIMIT = '150';

export interface ConductorOptions {
  /** How long Conductor waits for QuickBooks. */
  quickbooksTimeoutSeconds?: number;
  /** How long we wait for Conductor. Must be longer, or a write could finish after we gave up. */
  clientTimeoutMs?: number;
}

type Query = Record<string, string | string[] | undefined>;

interface ListResponse<T> {
  data?: T[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

/** HTTP client for Conductor's QuickBooks Desktop API (docs.conductor.is). */
export class ConductorClient {
  private readonly quickbooksTimeoutSeconds: number;
  private readonly clientTimeoutMs: number;

  constructor(options: ConductorOptions = {}) {
    this.quickbooksTimeoutSeconds = options.quickbooksTimeoutSeconds ?? 60;
    this.clientTimeoutMs = options.clientTimeoutMs ?? (this.quickbooksTimeoutSeconds + 15) * 1000;
  }

  get<T>(ctx: ConnCtx, path: string, query: Query = {}): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) qs.append(k, one);
    }
    const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
    return this.request<T>(ctx, 'GET', `${path}${suffix}`);
  }

  post<T>(ctx: ConnCtx, path: string, body: unknown): Promise<T> {
    return this.request<T>(ctx, 'POST', path, body);
  }

  /**
   * Reads every page. A list cursor dies 20 seconds after the previous page, so
   * callers get the whole list at once instead of working between pages.
   */
  async listAll<T>(ctx: ConnCtx, path: string, query: Query = {}): Promise<T[]> {
    const out: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const res = await this.get<ListResponse<T>>(ctx, path, { ...query, limit: PAGE_LIMIT, cursor });
      if (!Array.isArray(res.data)) {
        throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BAD_RESPONSE', `QuickBooks list ${path} came back without data`);
      }
      out.push(...res.data);
      if (!res.hasMore) return out;
      if (!res.nextCursor || seen.has(res.nextCursor)) {
        throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BAD_RESPONSE', `QuickBooks list ${path} is incomplete`);
      }
      cursor = res.nextCursor;
      seen.add(cursor);
    }
  }

  private async request<T>(ctx: ConnCtx, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const apiKey = String(
      ctx.credentials.conductorApiKey ?? process.env.CONDUCTOR_SECRET_KEY ?? process.env.CONDUCTOR_API_KEY ?? '',
    );
    const endUserId = String(ctx.credentials.endUserId ?? '');
    if (!apiKey || !endUserId) {
      throw new ErpConnectorError('FATAL', 'CONDUCTOR_AUTH_MISSING', 'The Conductor secret key or end-user ID is missing');
    }

    let status: number;
    let text: string;
    try {
      const res = await fetch(`${BASE_URL}/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Conductor-End-User-Id': endUserId,
          'Conductor-Timeout-Seconds': String(this.quickbooksTimeoutSeconds),
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(this.clientTimeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new ErpConnectorError(
        'RETRYABLE',
        timedOut ? 'CONDUCTOR_TIMEOUT' : 'CONDUCTOR_NETWORK',
        timedOut ? 'QuickBooks did not answer in time' : 'Could not reach the QuickBooks connection service',
        { maybeCommitted: method === 'POST' },
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (status >= 200 && status < 300) {
      if (json === null || typeof json !== 'object') {
        throw new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BAD_RESPONSE', 'QuickBooks sent an unreadable response', {
          maybeCommitted: method === 'POST',
        });
      }
      return json as T;
    }
    throw toConnectorError(status, json, method === 'POST');
  }
}

const OFFLINE_CODES = new Set([
  'INTEGRATION_CONNECTION_NOT_SET_UP',
  'INTEGRATION_CONNECTION_NOT_ACTIVE',
  'QBD_CONNECTION_ERROR',
  'QBD_COMPANY_FILE_MISMATCH',
  'QBD_WRONG_COMPANY_FILE_OPEN',
]);

function toConnectorError(status: number, json: unknown, isWrite: boolean): ErpConnectorError {
  // The docs show the error object but not whether the body wraps it in `error`; accept both.
  const outer = (json ?? {}) as Record<string, unknown>;
  const e = (outer.error && typeof outer.error === 'object' ? outer.error : outer) as {
    message?: unknown;
    type?: unknown;
    code?: unknown;
  };
  const code = typeof e.code === 'string' ? e.code : '';
  const type = typeof e.type === 'string' ? e.type : '';
  const message = typeof e.message === 'string' ? e.message : `QuickBooks connection error (HTTP ${status})`;

  if (/external guid must be unique/i.test(message)) {
    return new ErpConnectorError('RETRYABLE', 'ERP_ALREADY_WRITTEN', message, { maybeCommitted: true });
  }
  if (code === 'QBD_REQUEST_TIMEOUT') {
    return new ErpConnectorError('RETRYABLE', code, message, {
      maybeCommitted: isWrite && !/before it was sent/i.test(message),
    });
  }
  if (OFFLINE_CODES.has(code) || type === 'INTEGRATION_CONNECTION_ERROR') {
    return new ErpConnectorError('CONNECTION', code || 'QBD_OFFLINE', message);
  }
  if (status === 401 || status === 403 || type === 'AUTHENTICATION_ERROR' || type === 'PERMISSION_ERROR') {
    return new ErpConnectorError('FATAL', 'CONDUCTOR_AUTH_REVOKED', message);
  }
  if (code === 'QBD_REQUEST_ERROR') return new ErpConnectorError('USER_FIXABLE', code, message);
  if (status === 429) return new ErpConnectorError('RETRYABLE', 'CONDUCTOR_BUSY', message, { maybeCommitted: false });
  if (status === 408 || status >= 500 || code === 'QBD_INCOMPLETE_RESPONSE') {
    return new ErpConnectorError('RETRYABLE', code || 'CONDUCTOR_TRANSIENT', message, { maybeCommitted: isWrite });
  }
  if (type === 'INTEGRATION_ERROR' || status === 404) {
    return new ErpConnectorError('USER_FIXABLE', 'QBD_REQUEST_ERROR', message);
  }
  return new ErpConnectorError('USER_FIXABLE', code || 'CONDUCTOR_REJECTED', message);
}
