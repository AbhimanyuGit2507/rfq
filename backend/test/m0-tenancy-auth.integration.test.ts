import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import * as OTPAuth from 'otpauth';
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

describe('M0 Tenancy, Forced RLS, Catalog Assertions & Auth (Testcontainers)', () => {
  let pgContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let redisContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let migratorPool: pg.Pool;
  let appUrlDb: string;
  let app: Awaited<ReturnType<typeof import('@nestjs/testing').TestingModule.prototype.createNestApplication>>;
  let platform: PlatformService;
  let tenancy: TenancyService;
  let auth: AuthService;

  const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userA = '11111111-1111-4111-8111-111111111111';
  const userB = '22222222-2222-4222-8222-222222222222';

  beforeAll(async () => {
    pgContainer = await new GenericContainer('pgvector/pgvector:pg16')
      .withEnvironment({
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'pg_root_password',
        POSTGRES_DB: 'cd_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .start();

    const pgHost = pgContainer.getHost();
    const pgPort = pgContainer.getMappedPort(5432);
    const redisHost = redisContainer.getHost();
    const redisPort = redisContainer.getMappedPort(6379);

    const rootUrl = `postgresql://postgres:pg_root_password@${pgHost}:${pgPort}/cd_test`;
    migratorPool = new pg.Pool({ connectionString: rootUrl });

    // Run all SQL migrations 0001..0011 in order
    const migrationsDir = path.join(repoRoot, 'prisma', 'migrations');
    const dirs = fs.readdirSync(migrationsDir).sort();
    for (const dir of dirs) {
      const sqlPath = path.join(migrationsDir, dir, 'migration.sql');
      if (fs.existsSync(sqlPath)) {
        const sql = fs.readFileSync(sqlPath, 'utf8');
        await migratorPool.query(sql);
      }
    }

    appUrlDb = `postgresql://cd_app:cd_app_dev_password@${pgHost}:${pgPort}/cd_test`;
    process.env.MODE = 'all';
    process.env.PORT = '3001';
    process.env.DATABASE_URL = appUrlDb;
    process.env.REDIS_URL = `redis://${redisHost}:${redisPort}`;
    process.env.S3_ENDPOINT = 'http://localhost:9000';
    process.env.S3_BUCKET = 'cd-test';
    process.env.S3_ACCESS_KEY = 'minioadmin';
    process.env.S3_SECRET_KEY = 'minioadmin';
    process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.SESSION_SECRET = 'test-session-secret-with-at-least-32-bytes';
    process.env.APP_BASE_URL = 'http://localhost:3001';
    process.env.WEB_BASE_URL = 'http://localhost:5173';
    process.env.CORS_ORIGINS = 'http://localhost:5173';
    process.env.SIDECAR_URL = 'http://localhost:8001';
    process.env.INTERNAL_API_KEY = 'test-internal-api-key-123456';
    process.env.INTAKE_DOMAIN = 'in.test.local';
    process.env.INBOUND_MAIL_WEBHOOK_SECRET = 'test-webhook-secret';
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

    await platform.createTenant({ id: tenantA, slug: 'tenant-a', name: 'Tenant A' });
    await platform.createTenant({ id: tenantB, slug: 'tenant-b', name: 'Tenant B' });

    const hashA = await auth.hashPassword('SecretPass123!');
    const hashB = await auth.hashPassword('SecretPass123!');

    await tenancy.withTenant(tenantA, async (tx) => {
      await tx.user.create({
        data: { id: userA, tenant_id: tenantA, name: 'Admin A', email: 'a@tenanta.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantA } });
      await tx.customer.create({
        data: { tenant_id: tenantA, erp_customer_id: 'C-A1', name: 'Acme A' },
      });
      await tx.catalogItem.create({
        data: {
          tenant_id: tenantA,
          erp_item_id: 'ITEM-A1',
          sku: 'SKU-A1',
          sku_norm: 'SKUA1',
          name: 'Bolt A',
        },
      });
    });
    await platform.createIdentity(userA, tenantA, 'a@tenanta.test', hashA);

    await tenancy.withTenant(tenantB, async (tx) => {
      await tx.user.create({
        data: { id: userB, tenant_id: tenantB, name: 'Admin B', email: 'b@tenantb.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantB } });
      await tx.customer.create({
        data: { tenant_id: tenantB, erp_customer_id: 'C-B1', name: 'Beta B' },
      });
      await tx.catalogItem.create({
        data: {
          tenant_id: tenantB,
          erp_item_id: 'ITEM-B1',
          sku: 'SKU-B1',
          sku_norm: 'SKUB1',
          name: 'Bolt B',
        },
      });
    });
    await platform.createIdentity(userB, tenantB, 'b@tenantb.test', hashB);
  });

  afterAll(async () => {
    await app?.close();
    await migratorPool?.end();
    await pgContainer?.stop();
    await redisContainer?.stop();
  });

  it('verifies DB drift catalog assertions (§8.7): forced RLS on all tenant tables, NULLS NOT DISTINCT, freeze triggers, audit grants', async () => {
    const rlsCheck = await migratorPool.query<{
      tablename: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policy_count: string;
    }>(`
      SELECT c.relname AS tablename, c.relrowsecurity, c.relforcerowsecurity,
             (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id'
        )
    `);
    expect(rlsCheck.rows.length).toBeGreaterThanOrEqual(30);
    for (const row of rlsCheck.rows) {
      expect(row.relrowsecurity, `${row.tablename} relrowsecurity`).toBe(true);
      expect(row.relforcerowsecurity, `${row.tablename} relforcerowsecurity`).toBe(true);
      expect(Number(row.policy_count), `${row.tablename} policy_count`).toBeGreaterThanOrEqual(1);
    }

    const idxCheck = await migratorPool.query<{ indnullsnotdistinct: boolean }>(`
      SELECT i.indnullsnotdistinct
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'sku_aliases_unique_scope'
    `);
    expect(idxCheck.rows[0]?.indnullsnotdistinct).toBe(true);

    const trigCheck = await migratorPool.query<{ tgname: string }>(`
      SELECT tgname FROM pg_trigger
      WHERE tgname IN ('trg_quote_versions_freeze', 'trg_quote_lines_freeze') AND NOT tgisinternal
    `);
    expect(trigCheck.rows.map((r) => r.tgname).sort()).toEqual([
      'trg_quote_lines_freeze',
      'trg_quote_versions_freeze',
    ]);

    // cd_app cannot UPDATE/DELETE audit_events or SELECT platform.login_identities
    const appPool = new pg.Pool({ connectionString: appUrlDb });
    try {
      await expect(appPool.query('SELECT * FROM platform.login_identities')).rejects.toThrow();
      await expect(appPool.query('UPDATE public.audit_events SET action = $1', ['x'])).rejects.toThrow();
      await expect(appPool.query('DELETE FROM public.audit_events')).rejects.toThrow();
    } finally {
      await appPool.end();
    }
  });

  it('enforces forced RLS: Tenant A sees zero Tenant B rows, fails closed without withTenant, and resets pooled connection setting', async () => {
    const customersA = await tenancy.withTenant(tenantA, (tx) => tx.customer.findMany());
    expect(customersA).toHaveLength(1);
    expect(customersA[0]?.name).toBe('Acme A');

    const itemsA = await tenancy.withTenant(tenantA, (tx) => tx.catalogItem.findMany());
    expect(itemsA).toHaveLength(1);
    expect(itemsA[0]?.sku).toBe('SKU-A1');

    // Without setting app.tenant_id, cd_app sees 0 rows (fail closed)
    const directRes = await platform.getPrismaClient().customer.findMany();
    expect(directRes).toHaveLength(0);

    // Pooled connection reuse check (§8.2): current_setting must be empty after withTenant
    const poolCheck = await platform.getPgPool().query<{ val: string | null }>(
      `SELECT current_setting('app.tenant_id', true) AS val`,
    );
    expect(poolCheck.rows[0]?.val ?? '').toBe('');
  });

  it('enforces immutable frozen quote versions via DB triggers', async () => {
    await tenancy.withTenant(tenantA, async (tx) => {
      const q = await tx.quotation.create({
        data: { tenant_id: tenantA, quote_number: 'Q-2026-000001', status: 'draft' },
      });
      const v = await tx.quoteVersion.create({
        data: {
          tenant_id: tenantA,
          quotation_id: q.id,
          version: 1,
          status: 'approved',
          header: {},
          subtotal: '100.000000',
          total: '100.000000',
          frozen_at: new Date(),
        },
      });
      await expect(
        tx.quoteVersion.update({ where: { id: v.id }, data: { total: '1.000000' } }),
      ).rejects.toThrow(/frozen/i);
      await expect(
        tx.quoteLine.create({
          data: {
            tenant_id: tenantA,
            version_id: v.id,
            line_no: 1,
            qty: '1',
            uom: 'EA',
            base_qty: '1',
            unit_price: '10',
            price_source: 'MANUAL',
            extended_price: '10',
          },
        }),
      ).rejects.toThrow(/frozen/i);
    });
  });

  it('supports login, CSRF guard, /me, MFA TOTP challenge, and 10-failure lockout', async () => {
    const server = app.getHttpServer();

    // Successful login
    const loginRes = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'a@tenanta.test', password: 'SecretPass123!' })
      .expect(200);
    expect(loginRes.body.mfaRequired).toBe(false);
    expect(loginRes.body.csrfToken).toBeTruthy();
    const cookies = loginRes.headers['set-cookie'] as unknown as string[];
    expect(cookies.some((c) => c.startsWith('cd_session='))).toBe(true);
    const csrf = loginRes.body.csrfToken as string;

    // GET /me works with cookie
    const meRes = await request(server).get('/v1/auth/me').set('Cookie', cookies).expect(200);
    expect(meRes.body.user.email).toBe('a@tenanta.test');

    // State-changing POST without X-CSRF-Token rejected with 403
    await request(server).post('/v1/auth/mfa/setup').set('Cookie', cookies).expect(403);

    // Enable MFA for userA
    const setupRes = await request(server)
      .post('/v1/auth/mfa/setup')
      .set('Cookie', cookies)
      .set('X-CSRF-Token', csrf)
      .expect(201);
    const secret = setupRes.body.secretBase32 as string;
    const totp = new OTPAuth.TOTP({
      issuer: 'Counterdesk',
      label: 'a@tenanta.test',
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(secret),
    });
    await request(server)
      .post('/v1/auth/mfa/confirm')
      .set('Cookie', cookies)
      .set('X-CSRF-Token', csrf)
      .send({ secretBase32: secret, code: totp.generate() })
      .expect(201);

    // Login again -> MFA required -> verify
    const mfaChallenge = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'a@tenanta.test', password: 'SecretPass123!' })
      .expect(200);
    expect(mfaChallenge.body.mfaRequired).toBe(true);

    const mfaVerify = await request(server)
      .post('/v1/auth/mfa')
      .send({ pendingToken: mfaChallenge.body.pendingToken, code: totp.generate() })
      .expect(200);
    expect(mfaVerify.body.user.tenantId).toBe(tenantA);

    // Lockout after 10 bad passwords on userB
    for (let i = 0; i < 10; i++) {
      await request(server)
        .post('/v1/auth/login')
        .send({ email: 'b@tenantb.test', password: 'WrongPassword!' })
        .expect(401);
    }
    // Even correct password is now rejected while locked
    await request(server)
      .post('/v1/auth/login')
      .send({ email: 'b@tenantb.test', password: 'SecretPass123!' })
      .expect(401);
  });
});
