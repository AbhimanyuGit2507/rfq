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
import { ErpService } from '../src/modules/erp/erp.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

describe('Phase 2–4 End-to-End (ERP Sync/Writeback, Orders, Followups, Sourcing, Copilot, Buyer Links)', () => {
  let pgContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let redisContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let minioContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let sidecarContainer: Awaited<ReturnType<GenericContainer['start']>>;
  let migratorPool: pg.Pool;
  let app: Awaited<ReturnType<typeof import('@nestjs/testing').TestingModule.prototype.createNestApplication>>;
  let platform: PlatformService;
  let tenancy: TenancyService;
  let auth: AuthService;
  let erp: ErpService;

  const tenantA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const tenantB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const userA = '11111111-1111-4111-8111-1111111111a1';
  const userB = '22222222-2222-4222-8222-2222222222b2';
  const partnerId = '99999999-9999-4999-8999-999999999999';

  beforeAll(async () => {
    pgContainer = await new GenericContainer('pgvector/pgvector:pg16')
      .withEnvironment({
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'pg_root_password',
        POSTGRES_DB: 'cd_p24',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    redisContainer = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();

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
    const rootUrl = `postgresql://postgres:pg_root_password@${pgHost}:${pgPort}/cd_p24`;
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
    for (let i = 0; i < 10; i++) {
      try {
        await s3.send(new CreateBucketCommand({ Bucket: 'cd-p24-bucket' }));
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    process.env.MODE = 'all';
    process.env.PORT = '3002';
    process.env.DATABASE_URL = `postgresql://cd_app:cd_app_dev_password@${pgHost}:${pgPort}/cd_p24`;
    process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
    process.env.S3_ENDPOINT = s3Endpoint;
    process.env.S3_BUCKET = 'cd-p24-bucket';
    process.env.S3_ACCESS_KEY = 'minioadmin';
    process.env.S3_SECRET_KEY = 'minioadmin';
    process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.SESSION_SECRET = 'test-session-secret-with-at-least-32-bytes';
    process.env.APP_BASE_URL = 'http://localhost:3002';
    process.env.WEB_BASE_URL = 'http://localhost:5173';
    process.env.CORS_ORIGINS = 'http://localhost:5173';
    process.env.SIDECAR_URL = 'http://127.0.0.1:8001';
    process.env.INTERNAL_API_KEY = 'test-internal-api-key-123456';
    process.env.INTAKE_DOMAIN = 'in.test.local';
    process.env.INBOUND_MAIL_WEBHOOK_SECRET = 'test-webhook-secret';
    process.env.GRAPH_WEBHOOK_CLIENT_STATE = 'test-graph-state';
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
    erp = moduleRef.get(ErpService);

    await platform.createTenant({ id: tenantA, slug: 'acme2', name: 'Acme Phase2', regionPack: 'us' });
    await platform.createTenant({ id: tenantB, slug: 'beta2', name: 'Beta Phase2', regionPack: 'ca' });

    const pwA = await auth.hashPassword('PassA12345!');
    const pwB = await auth.hashPassword('PassB12345!');

    await tenancy.withTenant(tenantA, async (tx) => {
      await tx.user.create({
        data: { id: userA, tenant_id: tenantA, name: 'Admin A', email: 'admin2@acme.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantA, rep_view_all: true, region_pack: 'us' } });
    });

    await tenancy.withTenant(tenantB, async (tx) => {
      await tx.user.create({
        data: { id: userB, tenant_id: tenantB, name: 'User B', email: 'user2@beta.test', role: 'admin' },
      });
      await tx.tenantSettings.create({ data: { tenant_id: tenantB, rep_view_all: true, region_pack: 'ca' } });
    });

    await platform.createIdentity(userA, tenantA, 'admin2@acme.test', pwA);
    await platform.createIdentity(userB, tenantB, 'user2@beta.test', pwB);

    // Seed multi-tenant membership + reseller partner row in platform schema
    await migratorPool.query(
      `INSERT INTO platform.memberships (user_id, tenant_id, role, is_default)
       VALUES ($1, $2, 'admin', true), ($1, $3, 'admin', false)`,
      [userA, tenantA, tenantB],
    );
    await migratorPool.query(
      `INSERT INTO platform.reseller_partners (id, name, slug) VALUES ($1, 'Industrial Resellers', 'ind-resellers')`,
      [partnerId],
    );
    await migratorPool.query(
      `INSERT INTO platform.partner_tenants (partner_id, tenant_id, consented_data) VALUES ($1, $2, false)`,
      [partnerId, tenantA],
    );
  });

  afterAll(async () => {
    await app?.close();
    await migratorPool?.end();
    await sidecarContainer?.stop();
    await minioContainer?.stop();
    await redisContainer?.stop();
    await pgContainer?.stop();
  });

  it('enforces FORCED RLS on all Phase 2-4 tenant tables and executes ERP, Order Desk, Followups, Source Desk, Copilot & Buyer Links end-to-end', async () => {
    // 1. Verify FORCED RLS on all 18 new Phase 2-4 public tables
    const phase24Tables = [
      'erp_connections',
      'sync_cursors',
      'sync_runs',
      'erp_writeback_logs',
      'inbound_orders',
      'inbound_order_lines',
      'order_differences',
      'followups',
      'billing_subscriptions',
      'vendor_requests',
      'vendor_request_lines',
      'vendor_quotes',
      'vendor_quote_lines',
      'tenant_documents',
      'tenant_document_chunks',
      'copilot_conversations',
      'copilot_messages',
      'buyer_quote_links',
    ];
    const rlsRes = await migratorPool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
      [phase24Tables],
    );
    expect(rlsRes.rows).toHaveLength(phase24Tables.length);
    for (const row of rlsRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    const server = app.getHttpServer();
    const loginRes = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'admin2@acme.test', password: 'PassA12345!' })
      .expect(200);
    const cookieA = loginRes.headers['set-cookie'] as unknown as string[];
    const csrfA = loginRes.body.csrfToken as string;

    // 2. Inject QBD Conductor bench with simulated timeout-after-commit on first write
    const benchState = {
      online: true,
      simulateTimeoutAfterCommit: true,
      items: [
        {
          erpItemId: 'QBD-HB-050',
          sku: 'HB-050-13-200-304',
          mpn: null,
          name: '1/2-13 x 2 Hex Bolt 304 SS',
          description: '1/2-13 x 2 304 SS hex bolt',
          baseUom: 'EA',
          uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
          listPrice: '2.50',
          standardCost: '1.10',
          qtyOnHand: '250',
          qtyAvailable: '250',
          isActive: true,
        },
        {
          erpItemId: 'QBD-HB-050-SUB',
          sku: 'HB-050-13-200-316',
          mpn: null,
          name: '1/2-13 x 2 Hex Bolt 316 SS',
          description: '1/2-13 x 2 316 SS marine hex bolt',
          baseUom: 'EA',
          uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
          listPrice: '3.20',
          standardCost: '1.45',
          qtyOnHand: '120',
          qtyAvailable: '120',
          isActive: true,
        },
      ],
      customers: [
        {
          erpCustomerId: 'C-QBD-100',
          name: 'BuyerCo Manufacturing',
          emailDomains: ['buyerco.test'],
          isActive: true,
        },
      ],
      docs: [] as Array<{ docType: 'ESTIMATE' | 'SALES_ORDER'; reference: string; externalId: string; doc: never }>,
    };
    erp.setBenchState(tenantA, benchState);

    await request(server)
      .post('/v1/erp/connect/QBD_CONDUCTOR')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ credentials: { conductorApiKey: 'cond-test', endUserId: 'eu-test' } })
      .expect(201);

    const catSync = await request(server)
      .post('/v1/erp/sync')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ entity: 'catalog', mode: 'full' })
      .expect(201);
    expect(catSync.body.upserted).toBe(2);

    const custSync = await request(server)
      .post('/v1/erp/sync')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ entity: 'customers', mode: 'full' })
      .expect(201);
    expect(custSync.body.upserted).toBe(1);

    const healthRes = await request(server).get('/v1/erp/health').set('Cookie', cookieA).expect(200);
    expect(healthRes.body.ok).toBe(true);

    // Check substitutes endpoint returns 316 sibling for 304 bolt
    const catalogList = await request(server).get('/v1/catalog/search?q=HB-050-13-200-304').set('Cookie', cookieA).expect(200);
    const bolt304Id = catalogList.body.items[0].id as string;
    const subsRes = await request(server).get(`/v1/catalog/items/${bolt304Id}/substitutes`).set('Cookie', cookieA).expect(200);
    expect(subsRes.body.items.length).toBeGreaterThanOrEqual(1);

    // 3. Microsoft Graph webhook handshake + inbound RFQ creation
    await platform.registerExternalRoute('graph', 'sub-acme-1', tenantA);
    const valRes = await request(server).post('/v1/webhooks/graph?validationToken=graph-ok-token').expect(200);
    expect(valRes.text).toBe('graph-ok-token');

    await request(server)
      .post('/v1/webhooks/graph')
      .send({
        value: [
          {
            clientState: 'test-graph-state',
            subscriptionId: 'sub-acme-1',
            resourceData: {
              id: 'msg-graph-1',
              from: 'buyer@buyerco.test',
              subject: 'Quote Request Plant 2',
              body: 'Hi team\nShip To: Plant 2 Dock\n20 ea 1/2-13 x 2 304 SS hex bolt\n100 ea 1/2-13 x 2 316 SS hex bolt',
            },
          },
        ],
      })
      .expect(200);

    let rfqInbox: { id: string; quotationId: string; quoteNumber: string } | undefined;
    for (let i = 0; i < 60; i++) {
      const inbox = await request(server).get('/v1/rfqs?tab=to_review').set('Cookie', cookieA).expect(200);
      rfqInbox = inbox.body.items.find((x: { quotationId?: string }) => Boolean(x.quotationId));
      if (rfqInbox) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(rfqInbox).toBeDefined();
    const quoteId = rfqInbox!.quotationId;
    const rfqDetail = await request(server).get(`/v1/rfqs/${rfqInbox!.id}`).set('Cookie', cookieA).expect(200);
    const firstLineId = rfqDetail.body.quote.version.lines[0].id as string;

    // 4. Phase 3 Source Desk: create vendor, request, parse reply, apply markup while quote is still draft
    const vendorRes = await request(server)
      .post('/v1/vendors')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ erpVendorId: 'V-FAST-1', name: 'Apex Mill Supply', emails: ['sales@apexmill.test'] })
      .expect(201);

    const vrRes = await request(server)
      .post(`/v1/quotes/${quoteId}/vendor-requests`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ lineIds: [firstLineId], vendorIds: [vendorRes.body.id] })
      .expect(201);
    const vrId = vrRes.body.items[0].id as string;

    const vqRes = await request(server)
      .post(`/v1/vendor-requests/${vrId}/parse-reply`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ replyText: 'We can supply at $1.20 EA, 5 days lead time', freightAmount: '10.00' })
      .expect(201);

    await request(server)
      .post(`/v1/vendor-quotes/${vqRes.body.id}/apply`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ markupPct: '30' })
      .expect(201);

    const postVendorApply = await request(server).get(`/v1/quotes/${quoteId}`).set('Cookie', cookieA).expect(200);
    const appliedLine = postVendorApply.body.version.lines.find((l: { id: string }) => l.id === firstLineId);
    expect(appliedLine.price_source).toBe('VENDOR_QUOTE');
    expect(Number(appliedLine.margin)).toBeCloseTo(0.2308, 4); // above the 22% floor, so no approval is needed
    expect(Number(postVendorApply.body.version.blended_margin)).toBeGreaterThan(0);
    expect(Number(postVendorApply.body.version.blended_margin)).toBeLessThan(0.56);

    // 5. Refresh live ERP snapshot -> submit quote -> write ESTIMATE recovering from timeout-after-commit!
    const refreshed = await request(server)
      .post(`/v1/quotes/${quoteId}/refresh-live`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    expect(refreshed.body.version.prices_live).toBe(true);

    await request(server)
      .post(`/v1/quotes/${quoteId}/submit`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ rowVersion: refreshed.body.version.row_version })
      .expect(201);

    const estWrite = await request(server)
      .post(`/v1/quotes/${quoteId}/write`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ docType: 'ESTIMATE' })
      .expect(201);
    expect(estWrite.body.status).toBe('SUCCESS');
    expect(benchState.docs).toHaveLength(1); // zero duplicates despite timeout-after-commit!

    // Clear timeout flag for subsequent Sales Order write
    benchState.simulateTimeoutAfterCommit = false;

    const writesList = await request(server).get(`/v1/quotes/${quoteId}/writes`).set('Cookie', cookieA).expect(200);
    expect(writesList.body.items).toHaveLength(1);

    // 6. Mark sent -> Follow-ups scheduled -> advance one due_at -> tick generates drafted opener
    await request(server).post(`/v1/quotes/${quoteId}/mark-sent`).set('Cookie', cookieA).set('X-CSRF-Token', csrfA).expect(201);
    const fuList = await request(server).get('/v1/followups').set('Cookie', cookieA).expect(200);
    expect(fuList.body.items).toHaveLength(3);

    await tenancy.withTenant(tenantA, async (tx) => {
      await tx.followup.update({
        where: { id: fuList.body.items[0].id },
        data: { due_at: new Date(Date.now() - 3600_000) },
      });
    });
    const tickRes = await request(server).post('/v1/followups/tick').set('Cookie', cookieA).set('X-CSRF-Token', csrfA).expect(201);
    expect(tickRes.body.drafted).toBe(1);

    const draftedFus = await request(server).get('/v1/followups?status=drafted').set('Cookie', cookieA).expect(200);
    expect(draftedFus.body.items[0].draft_subject).toBeTruthy();
    expect(draftedFus.body.items[0].draft_body).toBeTruthy();

    // 7. Order Desk: Inbound Purchase Order webhook with QTY mismatch -> compare -> resolve -> approve -> write SALES_ORDER
    await request(server)
      .post('/v1/webhooks/graph')
      .send({
        value: [
          {
            clientState: 'test-graph-state',
            subscriptionId: 'sub-acme-1',
            resourceData: {
              id: 'msg-po-1',
              from: 'buyer@buyerco.test',
              subject: 'Purchase Order PO-9901',
              body: `Please ship against ${rfqInbox!.quoteNumber}\nShip To: Plant 2 Dock\n10 ea 1/2-13 x 2 304 SS hex bolt\n100 ea 1/2-13 x 2 316 SS hex bolt`,
            },
          },
        ],
      })
      .expect(200);

    let orderItem: { id: string; status: string; differences: Array<{ id: string; kind: string }> } | undefined;
    for (let i = 0; i < 60; i++) {
      const ordList = await request(server).get('/v1/orders').set('Cookie', cookieA).expect(200);
      if (ordList.body.items.length > 0) {
        orderItem = ordList.body.items[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(orderItem).toBeDefined();
    expect(orderItem!.differences.some((d) => d.kind === 'QTY_CHANGED')).toBe(true);

    for (const d of orderItem!.differences) {
      await request(server)
        .post(`/v1/orders/${orderItem!.id}/resolve`)
        .set('Cookie', cookieA)
        .set('X-CSRF-Token', csrfA)
        .send({ diffId: d.id, resolution: 'accept_po' })
        .expect(201);
    }

    await request(server).post(`/v1/orders/${orderItem!.id}/approve`).set('Cookie', cookieA).set('X-CSRF-Token', csrfA).expect(201);
    const soWrite = await request(server)
      .post(`/v1/orders/${orderItem!.id}/write`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    expect(soWrite.body.status).toBe('SUCCESS');
    expect(soWrite.body.target_doc_type).toBe('SALES_ORDER');

    // Follow-ups cancelled automatically when PO approved
    const cancelledFus = await request(server).get('/v1/followups?status=cancelled').set('Cookie', cookieA).expect(200);
    expect(cancelledFus.body.items.length).toBeGreaterThanOrEqual(1);

    // 8. Copilot RAG doc ingest + chat + guarded write confirmation
    await request(server)
      .post('/v1/copilot/documents')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ title: 'Freight Policy', content: 'Free standard UPS ground freight on orders over $1500.' })
      .expect(201);

    const chatRes = await request(server)
      .post('/v1/copilot/chat')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ question: 'Please create draft quote for 304 SS bolt' })
      .expect(201);
    expect(chatRes.body.message.pending_action).toBeTruthy();

    const confirmRes = await request(server)
      .post(`/v1/copilot/actions/${chatRes.body.message.id}/confirm`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    expect(confirmRes.body.ok).toBe(true);
    expect(confirmRes.body.message.action_status).toBe('confirmed');
    expect(confirmRes.body.result.quotationId).toBeTruthy();

    // Re-confirming an already confirmed action fails with 409 Conflict
    await request(server)
      .post(`/v1/copilot/actions/${chatRes.body.message.id}/confirm`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(409);

    // 9. Buyer Quote Link (public, zero internal costs/margins leaked)
    const blRes = await request(server)
      .post(`/v1/quotes/${quoteId}/buyer-link`)
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .expect(201);
    const blView = await request(server).get(`/v1/buyer-links/${blRes.body.token}`).expect(200);
    expect(blView.body.quoteNumber).toBe(rfqInbox!.quoteNumber);
    expect(JSON.stringify(blView.body)).not.toContain('unit_cost');
    expect(JSON.stringify(blView.body)).not.toContain('margin');

    const blRespond = await request(server)
      .post(`/v1/buyer-links/${blRes.body.token}/respond`)
      .send({ action: 'accept', buyerName: 'Jane Buyer', note: 'Approved' })
      .expect(201);
    expect(blRespond.body.status).toBe('accepted');

    // Second accept on an already accepted buyer link returns 409 Conflict
    await request(server)
      .post(`/v1/buyer-links/${blRes.body.token}/respond`)
      .send({ action: 'accept', buyerName: 'Jane Buyer' })
      .expect(409);

    // 10. Reports (JSON & CSV), Billing, SSO, Multi-tenant memberships, Partner Console
    const repJson = await request(server).get('/v1/reports/executive').set('Cookie', cookieA).expect(200);
    expect(repJson.body.quoteCount).toBeGreaterThanOrEqual(1);
    const repCsv = await request(server).get('/v1/reports/executive?format=csv').set('Cookie', cookieA).expect(200);
    expect(repCsv.text).toContain('metric,value');

    const billRes = await request(server).get('/v1/billing').set('Cookie', cookieA).expect(200);
    expect(billRes.body.plan).toBeTruthy();

    const ssoRes = await request(server).get('/v1/auth/sso/microsoft').expect(200);
    expect(ssoRes.body.authUrl).toContain('login.microsoftonline.com');

    // Unsigned SSO callback email claim is rejected with 401
    await request(server)
      .get(`/v1/auth/sso/microsoft/callback?state=${ssoRes.body.state}&email=admin2@acme.test`)
      .expect(401);

    // Valid signed SSO assertion issues a real session cookie
    const sso2 = await request(server).get('/v1/auth/sso/microsoft').expect(200);
    const ssoSig = crypto
      .createHmac('sha256', process.env.SESSION_SECRET!)
      .update(`microsoft|${sso2.body.state}|admin2@acme.test`)
      .digest('hex');
    const ssoCb = await request(server)
      .get(`/v1/auth/sso/microsoft/callback?state=${sso2.body.state}&email=admin2@acme.test&sig=${ssoSig}`)
      .expect(200);
    expect(ssoCb.headers['set-cookie']).toBeTruthy();
    expect(ssoCb.body.csrfToken).toBeTruthy();

    const tenantsRes = await request(server).get('/v1/auth/tenants').set('Cookie', cookieA).expect(200);
    expect(tenantsRes.body.items).toHaveLength(2);

    // Multi-tenant switch-tenant issues new session cookie & resolves target tenant cleanly
    const swRes = await request(server)
      .post('/v1/auth/switch-tenant')
      .set('Cookie', cookieA)
      .set('X-CSRF-Token', csrfA)
      .send({ tenantId: tenantB })
      .expect(201);
    const switchedCookies = swRes.headers['set-cookie'] as unknown as string[];
    expect(switchedCookies).toBeTruthy();
    const meSwitched = await request(server).get('/v1/auth/me').set('Cookie', switchedCookies).expect(200);
    expect(meSwitched.body.user.tenantId).toBe(tenantB);

    const partnerRes = await request(server).get(`/v1/partners/${partnerId}/tenants`).set('Cookie', cookieA).expect(200);
    expect(partnerRes.body.items).toHaveLength(1);
    expect(partnerRes.body.items[0].consented_data).toBe(false);

    // 11. Cross-tenant isolation on Phase 2-4 resources & partner endpoint
    const loginB = await request(server)
      .post('/v1/auth/login')
      .send({ email: 'user2@beta.test', password: 'PassB12345!' })
      .expect(200);
    const cookieB = loginB.headers['set-cookie'] as unknown as string[];
    await request(server).get(`/v1/partners/${partnerId}/tenants`).set('Cookie', cookieB).expect(403);
    await request(server).get(`/v1/orders/${orderItem!.id}`).set('Cookie', cookieB).expect(404);
    await request(server).get(`/v1/vendor-requests/${vrId}`).set('Cookie', cookieB).expect(404);
    const docsB = await request(server).get('/v1/copilot/documents').set('Cookie', cookieB).expect(200);
    expect(docsB.body.items).toHaveLength(0);
  });
});
