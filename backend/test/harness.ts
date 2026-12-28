import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import request from 'supertest';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { createDbRoles } from '../../scripts/create-db-roles.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEBHOOK_SECRET = 'test-webhook-secret';
const INTERNAL_KEY = 'test-internal-api-key-123456';
export const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const PASSWORD = 'PassA12345!';
const APP_DB_PASSWORD = 'integration-app-password';
const MIGRATOR_DB_PASSWORD = 'integration-migrator-password';

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });

export interface Email {
  from: string;
  subject: string;
  body: string;
  attachments?: Array<{ name: string; content: string | Buffer }>;
  headers?: string[];
}

export interface Stack {
  /** Database superuser, for looking past row security. */
  adminDbUrl: string;
  app: NestExpressApplication;
  /** Signed-in admin of the one test tenant. */
  api(method: 'get' | 'post' | 'patch' | 'delete', url: string, body?: object): request.Test;
  importCatalog(csv: string): Promise<void>;
  addCustomer(c: { erpId: string; name: string; domain: string }): Promise<string>;
  /** Sends a signed inbound email and waits until it is stored. */
  sendMail(email: Email): Promise<void>;
  /** Sends a signed inbound email and waits for the drafted quote. */
  quoteFor(email: Email, waitMs?: number): Promise<{ rfq: any; quote: any; version: any }>;
  /** Delivers an email without waiting for what becomes of it. */
  deliver(email: Email): Promise<unknown>;
  get<T>(token: abstract new (...args: never[]) => T): T;
  /** Redis hangs while the work runs, as it does on a machine that ran out of memory. */
  withoutRedis<T>(work: () => Promise<T>): Promise<T>;
  /** Stops the app and leaves the containers running. */
  stopApp(): Promise<void>;
  close(): Promise<void>;
}

/** Postgres, Redis, object storage and the sidecar in containers, and the whole backend in this process. */
export async function startStack(env: Record<string, string> = {}): Promise<Stack> {
  const sidecarPort = await freePort();
  const containers = await Promise.all([
    new GenericContainer('pgvector/pgvector:pg16')
      .withEnvironment({ POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'pg', POSTGRES_DB: 'cd' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start(),
    new GenericContainer('redis:7-alpine').withExposedPorts(6379).start(),
    new GenericContainer('rustfs/rustfs:latest')
      .withEnvironment({ RUSTFS_ACCESS_KEY: 'minioadmin', RUSTFS_SECRET_KEY: 'minioadmin', RUSTFS_ADDRESS: ':9000' })
      .withExposedPorts(9000)
      .start(),
    new GenericContainer('cd-sidecar-test')
      .withNetworkMode('host')
      .withEnvironment({ INTERNAL_API_KEY: INTERNAL_KEY })
      .withCommand(['uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(sidecarPort)])
      .withWaitStrategy(Wait.forLogMessage('Application startup complete', 1))
      .start(),
  ]);
  const [db, redis, s3c] = containers as StartedTestContainer[];
  const dbAt = `${db!.getHost()}:${db!.getMappedPort(5432)}/cd`;

  // The way a real deployment does it: own passwords, and migrations run by a role that is not a superuser.
  await createDbRoles({
    adminUrl: `postgresql://postgres:pg@${dbAt}`,
    appPassword: APP_DB_PASSWORD,
    migratorPassword: MIGRATOR_DB_PASSWORD,
  });
  const migrator = new pg.Client({ connectionString: `postgresql://cd_migrator:${MIGRATOR_DB_PASSWORD}@${dbAt}` });
  await migrator.connect();
  const migrations = path.join(repoRoot, 'prisma', 'migrations');
  for (const dir of fs.readdirSync(migrations).sort()) {
    const file = path.join(migrations, dir, 'migration.sql');
    if (fs.existsSync(file)) await migrator.query(fs.readFileSync(file, 'utf8'));
  }
  await migrator.end();

  const s3Endpoint = `http://127.0.0.1:${s3c!.getMappedPort(9000)}`;
  const s3 = new S3Client({
    endpoint: s3Endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
  for (let i = 0; ; i++) {
    try {
      await s3.send(new CreateBucketCommand({ Bucket: 'cd-test' }));
      break;
    } catch (err) {
      if (i === 20) throw err;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  Object.assign(process.env, {
    MODE: 'all',
    PORT: '3001',
    DATABASE_URL: `postgresql://cd_app:${APP_DB_PASSWORD}@${dbAt}`,
    REDIS_URL: `redis://${redis!.getHost()}:${redis!.getMappedPort(6379)}`,
    S3_ENDPOINT: s3Endpoint,
    S3_BUCKET: 'cd-test',
    S3_ACCESS_KEY: 'minioadmin',
    S3_SECRET_KEY: 'minioadmin',
    TOKEN_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes',
    APP_BASE_URL: 'http://localhost:3001',
    WEB_BASE_URL: 'http://localhost:5173',
    CORS_ORIGINS: 'http://localhost:5173',
    SIDECAR_URL: `http://127.0.0.1:${sidecarPort}`,
    INTERNAL_API_KEY: INTERNAL_KEY,
    INTAKE_DOMAIN: 'in.test.local',
    INBOUND_MAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
    LLM_PRIMARY_PROVIDER: 'mock',
    ...env,
  });
  const { loadConfig } = await import('../src/common/config.js');
  loadConfig();
  const { AppModule } = await import('../src/app.module.js');
  const { AuthService } = await import('../src/modules/auth/auth.service.js');
  const { PlatformService } = await import('../src/modules/platform/platform.service.js');
  const { TenancyService } = await import('../src/modules/tenancy/tenancy.service.js');

  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const { redisCounter } = await import('../src/common/rate-limit.js');
  const { RedisService } = await import('../src/modules/redis/redis.service.js');
  const { HTTP_APP_OPTIONS, configureHttp } = await import('../src/common/http-setup.js');
  const app = mod.createNestApplication<NestExpressApplication>({ ...HTTP_APP_OPTIONS, bufferLogs: false, logger: ['error'] });
  configureHttp(app, loadConfig(), redisCounter(mod.get(RedisService).getClient()));
  await app.init();
  const server = app.getHttpServer();
  const platform = mod.get(PlatformService);
  const tenancy = mod.get(TenancyService);

  const intake = 'acme-111111@in.test.local';
  const mailboxId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await platform.createTenant({ id: TENANT, slug: 'acme', name: 'Acme Fasteners' });
  await tenancy.withTenant(TENANT, async (tx) => {
    await tx.user.create({ data: { id: userId, tenant_id: TENANT, name: 'Admin', email: 'admin@acme.test', role: 'admin' } });
    await tx.tenantSettings.create({ data: { tenant_id: TENANT, rep_view_all: true, vertical_pack: 'fasteners' } });
    await tx.mailbox.create({
      data: { id: mailboxId, tenant_id: TENANT, kind: 'redirect', display_address: 'quotes@acme.test', intake_address: intake },
    });
  });
  await platform.createIdentity(userId, TENANT, 'admin@acme.test', await mod.get(AuthService).hashPassword(PASSWORD));
  await platform.registerIntakeRoute(intake, TENANT, mailboxId, true);

  const login = await request(server).post('/v1/auth/login').send({ email: 'admin@acme.test', password: PASSWORD }).expect(200);
  const cookie = login.headers['set-cookie'] as unknown as string[];
  const csrf = login.body.csrfToken as string;
  const api: Stack['api'] = (method, url, body) => {
    const r = request(server)[method](url).set('Cookie', cookie).set('X-CSRF-Token', csrf);
    return body ? r.send(body) : r;
  };

  let stopped: Promise<void> | undefined;
  const stopApp = () => (stopped ??= app.close());

  const postMail = async (email: Email): Promise<string> => {
    const messageId = `<${crypto.randomUUID()}@test>`;
    const boundary = 'BOUND';
    const mime = [
      `From: ${email.from}`,
      'To: quotes@acme.test',
      `Subject: ${email.subject}`,
      `Message-ID: ${messageId}`,
      ...(email.headers ?? []),
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      email.body,
      '',
      ...(email.attachments ?? []).flatMap((a) => [
        `--${boundary}`,
        `Content-Type: ${MIME[path.extname(a.name)] ?? 'text/csv'}; name="${a.name}"`,
        `Content-Disposition: attachment; filename="${a.name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(a.content as string).toString('base64'),
      ]),
      `--${boundary}--`,
    ].join('\r\n');
    const rawMimeBase64 = Buffer.from(mime).toString('base64');
    await request(server)
      .post('/v1/webhooks/inbound-mail')
      .set('X-Webhook-Signature', crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${intake}|${rawMimeBase64}`).digest('hex'))
      .send({ recipient: intake, rawMimeBase64 })
      .expect(200);
    return messageId;
  };

  return {
    adminDbUrl: `postgresql://postgres:pg@${dbAt}`,
    app,
    api,
    get: (token) => mod.get(token as never),
    async importCatalog(csv) {
      const imp = await api('post', '/v1/catalog/imports', { csvText: csv, mode: 'full' }).expect(201);
      await api('post', `/v1/catalog/imports/${imp.body.importId}/confirm-mapping`, { mapping: imp.body.proposedMapping }).expect(201);
    },
    addCustomer: (c) =>
      tenancy.withTenant(TENANT, async (tx) => {
        const row = await tx.customer.create({
          data: { tenant_id: TENANT, erp_customer_id: c.erpId, name: c.name, email_domains: [c.domain] },
        });
        return row.id;
      }),
    async sendMail(email) {
      const messageId = await postMail(email);
      for (let i = 0; i < 100; i++) {
        const stored = await tenancy.withTenant(TENANT, (tx) =>
          tx.message.findFirst({ where: { external_message_id: { contains: messageId.slice(1, -1) } } }),
        );
        if (stored) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`"${email.subject}" was not stored`);
    },
    deliver: postMail,

    async quoteFor(email, waitMs = 20_000) {
      const before = new Set<string>(
        (await api('get', '/v1/rfqs').expect(200)).body.items.map((x: { id: string }) => x.id),
      );
      await postMail(email);

      for (let i = 0; i < waitMs / 200; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const inbox = await api('get', '/v1/rfqs').expect(200);
        const item = inbox.body.items.find((x: { id: string; quotationId?: string }) => !before.has(x.id) && x.quotationId);
        if (!item) continue;
        const rfq = (await api('get', `/v1/rfqs/${item.id}`).expect(200)).body;
        // The draft is ready once the rules stage has run.
        if (!['rules.check', 'notify.draft'].includes(rfq.rfq?.stage ?? rfq.stage)) continue;
        return { rfq, quote: rfq.quote.quotation, version: rfq.quote.version };
      }
      throw new Error(`No quote drafted for "${email.subject}"`);
    },
    stopApp,
    async withoutRedis(work) {
      execFileSync('docker', ['pause', redis!.getId()]);
      try {
        return await work();
      } finally {
        execFileSync('docker', ['unpause', redis!.getId()]);
      }
    },
    async close() {
      await stopApp();
      await Promise.all(containers.map((c) => c.stop()));
    },
  };
}

/** Limits count per clock minute, so a test that fills one must not run across the turn of a minute. */
export async function enoughOfTheMinute(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 15_000) await new Promise((r) => setTimeout(r, left + 50));
}
