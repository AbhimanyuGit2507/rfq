import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig } from './common/config.js';
import { refuseUnsafeLogin } from './common/database-login.js';
import { refuseDefaultPasswords } from './common/default-passwords.js';
import { reportError } from './common/error-tracking.js';
import { HTTP_APP_OPTIONS, configureHttp } from './common/http-setup.js';
import { logJson } from './common/logger.js';
import { redisCounter } from './common/rate-limit.js';
import { HealthService } from './modules/health/health.service.js';
import { RedisIoAdapter } from './modules/events/redis-io.adapter.js';
import { RedisService } from './modules/redis/redis.service.js';

async function bootstrap() {
  const cfg = loadConfig();
  if (cfg.NODE_ENV === 'production') {
    await refuseDefaultPasswords(cfg.DATABASE_URL);
    await refuseUnsafeLogin(cfg.DATABASE_URL);
  }
  const crash = (where: string) => (err: unknown) => {
    logJson('error', 'The process stopped on an unhandled error', { where, err: err instanceof Error ? err.message : String(err) });
    void reportError(err, { where }).finally(() => process.exit(1));
  };
  process.on('unhandledRejection', crash('unhandledRejection'));
  process.on('uncaughtException', crash('uncaughtException'));

  if (cfg.MODE === 'worker') {
    const appCtx = await NestFactory.createApplicationContext(AppModule, { bufferLogs: true });
    appCtx.enableShutdownHooks();
    appCtx.get(HealthService).serve(cfg.PORT);
    logJson('info', 'Worker process started (MODE=worker)', { mode: cfg.MODE });
    return;
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, HTTP_APP_OPTIONS);
  const redisAdapter = new RedisIoAdapter(app, cfg.REDIS_URL);
  await redisAdapter.connectToRedis();
  app.useWebSocketAdapter(redisAdapter);

  configureHttp(app, cfg, redisCounter(app.get(RedisService).getClient()));
  app.enableShutdownHooks();

  await app.listen(cfg.PORT);
  logJson('info', `Backend listening on port ${cfg.PORT}`, { mode: cfg.MODE });
}

bootstrap().catch((err) => {
  logJson('error', 'Failed to boot backend', {
    err: err instanceof Error ? err.message : String(err),
  });
  void reportError(err, { where: 'startup' }).finally(() => process.exit(1));
});
