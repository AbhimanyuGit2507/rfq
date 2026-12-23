import 'reflect-metadata';
import crypto from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module.js';
import { loadConfig } from './common/config.js';
import { logJson } from './common/logger.js';
import { RedisIoAdapter } from './modules/events/redis-io.adapter.js';

async function bootstrap() {
  const cfg = loadConfig();

  if (cfg.MODE === 'worker') {
    const appCtx = await NestFactory.createApplicationContext(AppModule, { bufferLogs: true });
    appCtx.enableShutdownHooks();
    logJson('info', 'Worker process started (MODE=worker)', { mode: cfg.MODE });
    return;
  }

  const app = await NestFactory.create(AppModule, { bufferLogs: true, rawBody: true });
  const redisAdapter = new RedisIoAdapter(app, cfg.REDIS_URL);
  await redisAdapter.connectToRedis();
  app.useWebSocketAdapter(redisAdapter);

  app.use(helmet());
  app.use(cookieParser());
  app.use((req: Request & { requestId?: string }, res: Response, next: NextFunction) => {
    const rid = (req.headers['x-request-id'] as string | undefined) ?? crypto.randomUUID();
    req.requestId = rid;
    res.setHeader('X-Request-Id', rid);
    next();
  });

  const origins = cfg.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  app.enableCors({
    origin: origins,
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Idempotency-Key', 'X-Request-Id'],
  });

  await app.listen(cfg.PORT);
  logJson('info', `Backend listening on port ${cfg.PORT}`, { mode: cfg.MODE });
}

bootstrap().catch((err) => {
  logJson('error', 'Failed to boot backend', {
    err: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
