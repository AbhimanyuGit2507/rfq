import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { buildEvent, parseDsn, reportError } from '../../src/common/error-tracking.js';
import { testEnv } from './env.js';

describe('error tracking', () => {
  const got: Array<{ url?: string; auth?: string; body: string }> = [];
  let server: Server;
  let dsn: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got.push({ url: req.url, auth: req.headers['x-sentry-auth'] as string, body });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    dsn = `http://abc123@127.0.0.1:${(server.address() as AddressInfo).port}/42`;
  });
  afterAll(() => server.close());

  it('reads an address with and without a path', () => {
    expect(parseDsn('https://key@errors.example/7')?.url).toBe('https://errors.example/api/7/envelope/');
    expect(parseDsn('https://key@example.test/sentry/7')?.url).toBe('https://example.test/sentry/api/7/envelope/');
    expect(parseDsn('https://example.test/7')).toBeNull();
    expect(parseDsn('nonsense')).toBeNull();
  });

  it('never includes the message, which can quote a buyer or a price', () => {
    const err = Object.assign(new TypeError('Cannot price buyer@secret.test at 12.50'), { code: 'P2002' });
    const event = buildEvent(err, { where: 'GET /v1/quotes/:id', requestId: 'r1' }, 'production');
    expect(JSON.stringify(event)).not.toMatch(/secret|12\.50/);
    expect(event.exception.values[0]).toMatchObject({ type: 'TypeError', value: 'P2002' });
    expect(event.exception.values[0]?.stacktrace?.frames.at(-1)?.filename).toContain('test/unit/error-tracking.test.ts');
    expect(event.tags).toEqual({ request_id: 'r1' });
  });

  it('sends nothing until it is set up, then one message for a repeated error', async () => {
    const boom = new Error('x');
    loadConfig(testEnv());
    await reportError(boom, { where: 'job a' });
    expect(got).toHaveLength(0);

    loadConfig(testEnv({ ERROR_TRACKING_DSN: dsn }));
    await reportError(boom, { where: 'job a' });
    await reportError(boom, { where: 'job a' });
    await reportError(boom, { where: 'job b' });
    expect(got.map((g) => (JSON.parse(g.body.split('\n')[2]!) as { transaction: string }).transaction)).toEqual(['job a', 'job b']);
    expect(got[0]).toMatchObject({ url: '/api/42/envelope/' });
    expect(got[0]?.auth).toContain('sentry_key=abc123');
    loadConfig(testEnv());
  });
});
