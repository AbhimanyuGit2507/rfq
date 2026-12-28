import crypto from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import express from 'express';
import helmet from 'helmet';
import { type AppConfig, getConfig } from './config.js';
import { constantTimeEqual } from './crypto.js';
import { type Counter, rateLimit } from './rate-limit.js';
import { logJson } from './logger.js';
import { storable, storableValue } from './storable.js';
import { webOrigins } from './web-origins.js';

/** Options for creating the app. Body parsing is set up in configureHttp, per route. */
export const HTTP_APP_OPTIONS = { bufferLogs: true, rawBody: true, bodyParser: false } as const;

const DEFAULT_BODY_LIMIT = '100kb';
/** A 40 MB attachment is base64 inside the message, and the message is base64 inside the JSON. */
const INBOUND_MAIL_BODY_LIMIT = '75mb';
const CATALOG_IMPORT_BODY_LIMIT = '25mb';

type RawRequest = Request & { rawBody?: Buffer; requestId?: string };

const keepRawBody = (req: unknown, _res: unknown, buf: Buffer) => {
  if (buf.length > 0) (req as RawRequest).rawBody = buf;
};

/** Every value is one text, as the routes expect. Of a name that is there twice, the last one counts. */
const parseQuery = (query: string) => Object.fromEntries([...new URLSearchParams(query)].map(([k, v]) => [k, storable(v)]));

/** Turns body-parser errors (413, 415, bad JSON) into the API's normal error responses. */
function withHttpErrors(parser: RequestHandler): RequestHandler {
  return (req, res, next) =>
    parser(req, res, (err?: unknown) => {
      const status = (err as { status?: number } | undefined)?.status;
      if (err && status && status < 500) {
        next(new HttpException(status === 413 ? 'Request body is too large' : 'Request body could not be read', status));
      } else {
        next(err as Error | undefined);
      }
    });
}

function jsonBody(limit: string): RequestHandler {
  return withHttpErrors(express.json({ limit, verify: keepRawBody, reviver: storableValue }) as unknown as RequestHandler);
}

/** Reads a large body only for a caller that at least presents the credential the route checks. */
function largeJsonBody(limit: string, hasCredential: (req: Request) => boolean): RequestHandler {
  const parser = jsonBody(limit);
  return (req, res, next) => (req.method === 'POST' && hasCredential(req) ? parser(req, res, next) : next());
}

export function configureHttp(app: NestExpressApplication, cfg: Pick<AppConfig, 'CORS_ORIGINS' | 'TRUST_PROXY_HOPS'>, counter: Counter): void {
  app.set('trust proxy', cfg.TRUST_PROXY_HOPS);
  app.set('query parser', parseQuery);
  app.use((req: RawRequest, res: Response, next: NextFunction) => {
    const rid = (req.headers['x-request-id'] as string | undefined) ?? crypto.randomUUID();
    req.requestId = rid;
    res.setHeader('X-Request-Id', rid);
    const started = Date.now();
    res.on('finish', () => {
      // The pattern of the route and not the address, which can hold a buyer's link or a search.
      const route = (req.route as { path?: string } | undefined)?.path;
      if (route?.startsWith('/v1/health')) return;
      logJson('info', 'Request', { requestId: rid, method: req.method, route: route ?? 'none', status: res.statusCode, ms: Date.now() - started, tenantId: (req as { session?: { tenantId?: string } }).session?.tenantId });
    });
    next(req.path.includes('%00') ? new HttpException('This address cannot be read', 400) : undefined);
  });
  app.use(helmet());
  app.use(cookieParser());
  app.enableCors({
    origin: webOrigins(cfg),
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-Id'],
  });

  // The routes anyone can call without signing in, before a body is read.
  // Every page load asks who is signed in and where, and an office shares one address, so that is counted apart from
  // sign-ins. Everything that tries a password, a code or a link is a POST.
  const signIns = rateLimit(counter, 'auth', 60);
  const whoAmI = rateLimit(counter, 'me', 1_200);
  app.use('/v1/auth', (req: Request, res: Response, next: NextFunction) => (req.method === 'GET' ? whoAmI : signIns)(req, res, next));
  app.use('/v1/operator/login', rateLimit(counter, 'operator', 20));
  app.use('/v1/buyer-links', rateLimit(counter, 'buyer', 60));
  app.use('/v1/pilot-requests', rateLimit(counter, 'pilot', 20));
  app.use('/v1/updates', rateLimit(counter, 'updates', 60));
  app.use('/v1/webhooks', rateLimit(counter, 'webhooks', 600));

  // Checked before the body is read, because the body can be large and anyone can send one.
  app.use('/v1/webhooks/inbound-mail/postmark', (req: Request, _res: Response, next: NextFunction) => {
    const password = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /i, ''), 'base64').toString().split(':').slice(1).join(':');
    if (constantTimeEqual(password, getConfig().INBOUND_MAIL_WEBHOOK_SECRET)) return next();
    next(new HttpException('Wrong password for this webhook', 401));
  });
  app.use('/v1/webhooks/inbound-mail/postmark', largeJsonBody(INBOUND_MAIL_BODY_LIMIT, () => true));
  app.use(
    '/v1/webhooks/inbound-mail',
    largeJsonBody(INBOUND_MAIL_BODY_LIMIT, (req) => Boolean(req.headers['x-webhook-signature'])),
  );
  app.use(
    ['/v1/catalog/imports', '/v1/lists', '/v1/learning/imports'],
    largeJsonBody(CATALOG_IMPORT_BODY_LIMIT, (req) => Boolean((req.cookies as Record<string, string>)?.cd_session)),
  );
  // Amazon SNS sends JSON and calls it plain text.
  app.use('/v1/webhooks/ses', withHttpErrors(express.text({ type: () => true, limit: '300kb' }) as unknown as RequestHandler));
  // A body read above is marked as read, so these leave it alone.
  app.use(jsonBody(DEFAULT_BODY_LIMIT));
  app.use(
    withHttpErrors(
      express.urlencoded({ extended: true, limit: DEFAULT_BODY_LIMIT, verify: keepRawBody }) as unknown as RequestHandler,
    ),
  );
}

