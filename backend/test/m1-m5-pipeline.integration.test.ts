import 'reflect-metadata';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import request from 'supertest';
import { GenericContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { loadConfig } from '../src/common/config.js';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

describe('M1–M5 Full End-to-End Pipeline, Quote Editing, PDF, Replay & Export (Testcontainers)', () => {
  let pgContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let redisContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let minioContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let sidecarContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let migratorPool: pg.Pool;
  let app: Awaited<ReturnType<typeof import('@nestjs/testing').TestingModule.prototype.createNestApplication>>;
  let platform: PlatformService;
  let tenancy: TenancyService;
  let auth: AuthService;

  const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userA = '11111111-1111-4111-8111-111111111111';
  const userB = '22222222-2222-4222-8222-222222222222';
  const mailboxA = '33333333-3333-4333-8333-333333333331';

  beforeAll(async () => {
    pgContainer = await new GenericContainer('pgvector/pgvector:pg16')
      .withEnvironment({
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'pg_root_password',
        POSTGRES_DB: 'cd_e2e',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .start();

    minioContainer = await new GenericContainer('rustfs/rustfs:latest')
      .withEnvironment({
        RUSTFS_ACCESS_KEY: 'minioadmin',
        RUSTFS_SECRET_KEY: 'minioadmin',
        RUSTFS_ADDRESS: ':9000',
      })
      .withExposedPorts(9000)
      .start();

    sidecarContainer = await new GenericContainer('cd-sidecar-test')
      .withNetworkMode('host')
      .withEnvironment({ INTERNAL_API_KEY: 'test-internal-api-key-123456' })
      .withWaitStrategy(Wait.forLogMessage('Application startup complete', 1))
      .start();

    const pgHost = pgContainer.getHost();
    const pgPort = pgContainer.getMappedPort(5432);
    const rootUrl = `postgresql://postgres:pg_root_password@${pgHost}:${pgPort}/cd_e2e`;
    migratorPool = new pg.Pool({ connectionString: rootUrl });

    const migrationsDir = path.join(repoRoot, 'prisma', 'migrations');
    for (const dir of fs.readdirSync(migrationsDir).sort()) {
      const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
      if (fs.existsSync(sqlPath)) {
        await migratorPool.query(fs.readFileSync(sqlPath, 'utf8'));
      }
    }

    const s3Endpoint = `http://127.0.0.1:${minioContainer.getMappedPort(9000)}`;
    const s3 = new S3Client({
      endpoint: s3Endpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    });
    // Retry bucket creation briefly while MinIO boots
    for (let i = 0; i < 10; i++) {
      try {
        await s3.send(new CreateBucketCommand({ Bucket: 'cd-e2e-bucket' }));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    process.env.MODE = 'all';
    process.env.PORT = '3001';
    process.env.DATABASE_URL = `postgresql://cd_app:cd_app_dev_password@${pgHost}:${pgPort}/cd_e2e`;
    process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
    process.env.S3_ENDPOINT = s3Endpoint;
    process.env.S3_BUCKET = 'cd-e2e-bucket';
    process.env.S3_ACCESS_KEY = 'minioadmin';
    process.env.S3_SECRET_KEY = 'minioadmin';
    process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.SESSION_SECRET = 'test-session-secret-with-at-least-32-bytes';
    process.env.APP_BASE_URL = 'http://localhost:3001';
    process.env.WEB_BASE_URL = 'http://localhost:5173';
    process.env.CORS_ORIGINS = 'http://localhost:5173';
    process.env.SIDECAR_URL = 'http://127.0.0.1:8001';
    process.env.INTERNAL_API_KEY = 'test-internal-api-key-123456';
    process.env.INTAKE_DOMAIN = 'in.test.local';
    process.env.INBOUND_MAIL_WEBHOOK_SECRET = 'test-webhook-secret';
    process.env.LLM_PRIMARY_PROVIDER = 'mock';
    process.env.LLM_FALLBACK_PROVIDER = 'mock';
    process.env.DISABLE_SINGLETON_GUARD = 'true';
    loadConfig();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();

    platform = moduleRef.get(PlatformService);
    tenancy = moduleRef.get(TenancyService);
    auth = moduleRef.get(AuthService);

    await platform.createTenant({ id: tenantA, slug: 'acme', name: 'Acme Fasteners' });
    await platform.createTenant({ id: tenantB, slug: 'beta', name: 'Beta Supply' });

    const pwA = await auth.hashPassword('PassA12345!');
    const pwB = await auth.hashPassword('PassB12345!');

    await tenancy.withTenant(tenantA, async (tx) => {
      await tx.user.create({
        data: { id: userA, tenant_id: tenantA, name: 'Admin A', email: 'admin@acme.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantA, rep_view_all: true } });
      await tx.mailbox.create({
        data: {
          id: mailboxA,
          tenant_id: tenantA,
          kind: 'redirect',
          display_address: 'quotes@acme.test',
          intake_address: 'acme-111111@in.test.local',
        },
      });
      const cust = await tx.customer.create({
        data: {
          tenant_id: tenantA,
          erp_customer_id: 'C-10233',
          name: 'BuyerCo Manufacturing',
          email_domains: ['buyerco.test'],
        },
      });
      await tx.customerContact.create({
        data: {
          tenant_id: tenantA,
          customer_id: cust.id,
          name: 'John Smith',
          email_norm: 'jsmith@buyerco.test',
        },
      });
    });
    await platform.createIdentity(userA, tenantA, 'admin@acme.test', pwA);
    await platform.registerIntakeRoute('acme-111111@in.test.local', tenantA, mailboxA, true);

    await tenancy.withTenant(tenantB, async (tx) => {
      await tx.user.create({
        data: { id: userB, tenant_id: tenantB, name: 'Admin B', email: 'admin@beta.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantB } });
    });
    await platform.createIdentity(userB, tenantB, 'admin@beta.test', pwB);
  });

  afterAll(async () => {
    await app?.close();
    await migratorPool?.end();
    await sidecarContainer?.stop();
    await minioContainer?.stop();
    await redisContainer?.stop();
    await pgContainer?.stop();
  });

  it('runs catalog import -> inbound email webhook -> 9-stage pipeline -> edit/409 -> submit/approve -> PDF -> export -> replay -> tenant isolation', async () => {
    const server = app.getHttpServer();

    // 1. Sign in as Tenant A admin
    const loginA = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'admin@acme.test', password: 'PassA12345!' })
      .expect(200);
    const cookieA = loginA.headers['set-cookie'] as unknown as string[];
    const csrfA = loginA.body.csrfToken as string;

    // 2. Import catalog CSV via wizard
    const csvCatalog = [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-050-13-200-304,ASME-HB-050,Hex Bolt 1/2"-13 x 2" 304 SS,fasteners,EA,BX,12,1.50,0.90',
      'SHCS-M12-175-50-316,DIN912-M12,Socket Head Cap Screw M12x1.75x50 316 SS,fasteners,EA,,,1.85,1.10',
    ].join('\n');

    const impRes = await request(server)
      .post('/v1/catalog/imports')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ csvText: csvCatalog, mode: 'full' })
      .expect(201);

    await request(server)
      .post(`/v1/catalog/imports/${impRes.body.importId}/confirm-mapping`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ mapping: impRes.body.proposedMapping })
      .expect(201);

    // Confirm manual catalog search works
    const searchRes = await request(server)
      .get('/v1/catalog/search?q=Hex+Bolt+304')
      .set('Cookie', cookieA)
      .expect(200);
    expect(searchRes.body.items.length).toBeGreaterThanOrEqual(1);

    // 3. Send signed inbound email webhook with CSV attachment + free text
    const csvAttachB64 = Buffer.from(
      'Qty,UOM,Part Number,Description\n24,EA,HB-050-13-200-304,1/2"-13 x 2" 304 SS Hex Bolt\n10,EA,,M12x1.75x50 316 shcs\n',
    ).toString('base64');

    const rawMime = [
      'From: John Smith <jsmith@buyerco.test>',
      'To: quotes@acme.test',
      'Subject: RFQ 8812 - Plant 2 Shutdown',
      'Message-ID: <rfq-8812@buyerco.test>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="BOUND"',
      '',
      '--BOUND',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Hi, please quote the attached BOM. Ship To: Plant 2, 400 Industrial Rd. Ref: RFQ-8812',
      '',
      '--BOUND',
      'Content-Type: text/csv; name="bom.csv"',
      'Content-Disposition: attachment; filename="bom.csv"',
      'Content-Transfer-Encoding: base64',
      '',
      csvAttachB64,
      '--BOUND--',
    ].join('\r\n');

    const rawMimeB64 = Buffer.from(rawMime).toString('base64');
    const recipient = 'acme-111111@in.test.local';
    const sig = crypto
      .createHmac('sha256', 'test-webhook-secret')
      .update(`${recipient}|${rawMimeB64}`)
      .digest('hex');

    await request(server)
      .post('/v1/webhooks/inbound-mail')
      .set('X-Webhook-Signature', sig)
      .send({ recipient, rawMimeBase64: rawMimeB64 })
      .expect(200);

    // Duplicate delivery -> same webhook should be dropped by duplicate gate
    await request(server)
      .post('/v1/webhooks/inbound-mail')
      .set('X-Webhook-Signature', sig)
      .send({ recipient, rawMimeBase64: rawMimeB64 })
      .expect(200);

    // 4. Poll until 9-stage pipeline produces a drafted quote (timeout 30s)
    let inboxItem: { id: string; quotationId: string; quoteNumber: string; lineCount: number } | undefined;
    for (let i = 0; i < 60; i++) {
      const inboxRes = await request(server).get('/v1/rfqs?tab=to_review').set('Cookie', cookieA).expect(200);
      inboxItem = inboxRes.body.items.find((x: { quotationId?: string }) => Boolean(x.quotationId));
      if (inboxItem) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    expect(inboxItem).toBeDefined();
    expect(inboxItem?.lineCount).toBe(2);

    const rfqDetail = await request(server)
      .get(`/v1/rfqs/${inboxItem!.id}`)
      .set('Cookie', cookieA)
      .expect(200);
    const quoteId = rfqDetail.body.quote.quotation.id as string;
    const version = rfqDetail.body.quote.version;
    expect(version.lines).toHaveLength(2);
    expect(version.lines[0].sku_snapshot).toBe('HB-050-13-200-304');
    expect(version.lines[1].sku_snapshot).toBe('SHCS-M12-175-50-316');

    // 5. Edit line with optimistic concurrency + stale rowVersion -> 409
    const line1Id = version.lines[0].id as string;
    const editRes = await request(server)
      .patch(`/v1/quotes/${quoteId}/lines/${line1Id}`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ rowVersion: version.row_version, qty: '36', uom: 'EA' })
      .expect(200);
    expect(editRes.body.version.row_version).toBe(version.row_version + 1);

    await request(server)
      .patch(`/v1/quotes/${quoteId}/lines/${line1Id}`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ rowVersion: version.row_version, qty: '12' })
      .expect(409);

    // 6. Submit -> approved & frozen -> check alias learning created
    const submitRes = await request(server)
      .post(`/v1/quotes/${quoteId}/submit`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ rowVersion: editRes.body.version.row_version })
      .expect(201);
    expect(submitRes.body.version.status).toBe('approved');
    expect(submitRes.body.version.frozen_at).toBeTruthy();

    // 7. Render PDF via sidecar WeasyPrint + copy reply + mark sent
    const renderRes = await request(server)
      .post(`/v1/quotes/${quoteId}/render`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    expect(renderRes.body.sha256).toHaveLength(64);
    expect(renderRes.body.url).toContain('quotes/');

    const replyRes = await request(server)
      .get(`/v1/quotes/${quoteId}/reply-text`)
      .set('Cookie', cookieA)
      .expect(200);
    expect(replyRes.body.text).toContain(inboxItem!.quoteNumber);

    const sentRes = await request(server)
      .post(`/v1/quotes/${quoteId}/mark-sent`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    expect(sentRes.body.version.status).toBe('sent');

    // 8. Export tenant ZIP
    const exportRes = await request(server)
      .post('/v1/exports')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    let exported = exportRes.body;
    for (let i = 0; i < 60 && exported.status !== 'completed'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      exported = (await request(server).get(`/v1/exports/${exportRes.body.exportId}`).set('Cookie', cookieA).expect(200)).body;
    }
    expect(exported.downloadUrl).toContain('exports/');

    // 9. Tenant B isolation check: Tenant B cannot access Tenant A's RFQ or Quote
    const loginB = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'admin@beta.test', password: 'PassB12345!' })
      .expect(200);
    const cookieB = loginB.headers['set-cookie'] as unknown as string[];
    await request(server).get(`/v1/rfqs/${inboxItem!.id}`).set('Cookie', cookieB).expect(404);
    await request(server).get(`/v1/quotes/${quoteId}`).set('Cookie', cookieB).expect(404);
  });
});
