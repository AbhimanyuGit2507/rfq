import crypto from 'node:crypto';
import { getConfig } from './config.js';
import { logJson } from './logger.js';

export interface ErrorContext {
  /** Where it happened: a route pattern or a job name, never a URL with ids or tokens in it. */
  where: string;
  requestId?: string;
  tenantId?: string;
}

interface Target {
  url: string;
  auth: string;
}

/** Reads a Sentry-style DSN, https://<key>@<host>/<project>. Null when it is not one. */
export function parseDsn(dsn: string): Target | null {
  try {
    const u = new URL(dsn);
    const parts = u.pathname.split('/').filter(Boolean);
    const project = parts.pop();
    if (!u.username || !project || !/^https?:$/.test(u.protocol)) return null;
    const base = parts.length ? `/${parts.join('/')}` : '';
    return {
      url: `${u.protocol}//${u.host}${base}/api/${project}/envelope/`,
      auth: `Sentry sentry_version=7, sentry_client=counterdesk/1.0, sentry_key=${u.username}`,
    };
  } catch {
    return null;
  }
}

function framesOf(err: Error): Array<{ function: string; filename: string; lineno: number; in_app: boolean }> {
  return (err.stack ?? '')
    .split('\n')
    .map((l) => /^\s*at (?:(.+?) \()?(?:file:\/\/)?(.+?):(\d+):\d+\)?$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .slice(0, 30)
    .map((m) => {
      const filename = m[2]!.replace(/^.*?\/(node_modules|backend|packages|assets)\//, '$1/').split('?')[0]!;
      return { function: m[1] ?? '?', filename, lineno: Number(m[3]), in_app: !filename.startsWith('node_modules') };
    })
    .reverse();
}

/**
 * What leaves the building. An error message can quote a buyer's email or a price, so it is left
 * out: the request id finds the full message in our own logs.
 */
export function buildEvent(err: unknown, ctx: ErrorContext, environment: string) {
  const e = err instanceof Error ? err : new Error('Non-error thrown');
  const code = (e as { code?: unknown }).code;
  const frames = framesOf(e);
  return {
    event_id: crypto.randomUUID().replace(/-/g, ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    environment,
    transaction: ctx.where,
    tags: {
      ...(ctx.requestId ? { request_id: ctx.requestId } : {}),
      ...(ctx.tenantId ? { tenant_id: ctx.tenantId } : {}),
    },
    exception: {
      values: [
        {
          type: e.name,
          value: typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'See the log for this request',
          ...(frames.length ? { stacktrace: { frames } } : {}),
        },
      ],
    },
  };
}

const QUIET_MS = 60_000;
const MAX_PER_MINUTE = 60;
const lastSent = new Map<string, number>();
let windowStart = 0;
let sentInWindow = 0;

/** Sends an error to the tracker when ERROR_TRACKING_DSN is set. Never throws and never waits for long. */
export async function reportError(err: unknown, ctx: ErrorContext): Promise<void> {
  try {
    const cfg = getConfig();
    const target = cfg.ERROR_TRACKING_DSN ? parseDsn(cfg.ERROR_TRACKING_DSN) : null;
    if (!target) return;
    const event = buildEvent(err, ctx, cfg.NODE_ENV);
    const ex = event.exception.values[0]!;
    const top = ex.stacktrace?.frames.at(-1);
    // The same error over and over is one problem, not a thousand messages.
    const key = `${ctx.where}|${ex.type}|${ex.value}|${top?.filename}:${top?.lineno}`;
    const now = Date.now();
    if (now - (lastSent.get(key) ?? 0) < QUIET_MS) return;
    if (now - windowStart > QUIET_MS) [windowStart, sentInWindow] = [now, 0];
    if (++sentInWindow > MAX_PER_MINUTE) return;
    if (lastSent.size > 500) lastSent.clear();
    lastSent.set(key, now);

    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': target.auth },
      body: [{ event_id: event.event_id, sent_at: new Date().toISOString() }, { type: 'event' }, event]
        .map((part) => JSON.stringify(part))
        .join('\n'),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) logJson('warn', 'The error tracker refused an event', { status: res.status });
  } catch (sendErr) {
    logJson('warn', 'The error tracker could not be reached', {
      err: sendErr instanceof Error ? sendErr.message : String(sendErr),
    });
  }
}
