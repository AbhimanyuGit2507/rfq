import crypto from 'node:crypto';
import { S3Client, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import * as OTPAuth from 'otpauth';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { refuseUnsafeLogin } from '../src/common/database-login.js';
import { MaintenanceProcessor } from '../src/modules/admin/maintenance.processor.js';
import { HealthService } from '../src/modules/health/health.service.js';
import { AlertsService } from '../src/modules/notifications/alerts.service.js';
import { QUEUES } from '../src/modules/understanding/pipeline.constants.js';
import { IntakeService } from '../src/modules/intake/intake.service.js';
import { saveOperator } from '../src/modules/operator/save-operator.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { type FakeSmtp, fakeSmtp } from './fake-smtp.js';
import { type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
let smtp: FakeSmtp;
const OWNER = 'owner@counterdesk.test';
const http = () => request(s.app.getHttpServer());

beforeAll(async () => {
  smtp = await fakeSmtp();
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`, MAIL_FROM: 'Counterdesk <hello@counterdesk.test>' });
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

async function asOperator() {
  const op = await saveOperator(s.get(PlatformService), { email: OWNER, name: 'Owner' });
  const code = new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(op.secret) }).generate();
  const res = await http().post('/v1/operator/login').send({ email: OWNER, password: op.password, code }).expect(200);
  const cookie = res.headers['set-cookie'] as unknown as string[];
  return (url: string) => http().get(`/v1/operator${url}`).set('Cookie', cookie).expect(200);
}

it('says so when the worker has stopped, and writes to the operators once', async () => {
  const get = await asOperator();
  const health = s.get(HealthService);
  await http().get('/v1/health/worker').expect(200);
  expect((await get('/system')).body.worker).toBe(true);

  vi.useFakeTimers({ now: Date.now() + 10 * 60_000, toFake: ['Date'] });
  try {
    await http().get('/v1/health/worker').expect(503);
    // The API itself still works, and must not be restarted because of the worker.
    await http().get('/v1/health').expect(200);
    await health.watch();
    await health.watch();
  } finally {
    vi.useRealTimers();
  }
  const mails = () => smtp.mails.filter((m) => m.includes(`To: ${OWNER}`) && /worker/i.test(m));
  expect(mails()).toHaveLength(1);

  await health.beat();
  await health.watch();
  await http().get('/v1/health/worker').expect(200);
});

it('tells the operators about mail to an address that belongs to nobody', async () => {
  const get = await asOperator();
  const intake = s.get(IntakeService);
  for (let i = 0; i < 3; i++) {
    const res = await intake.handleInboundWebhook({ recipient: 'Typo-123@in.test.local', rawMime: Buffer.from('From: a@b.test\r\n\r\nHi'), requestId: 'r' });
    expect(res.status).toBe('quarantined');
  }
  expect((await get('/overview')).body.unknownMail).toEqual([expect.objectContaining({ address: 'typo-123@in.test.local', count: 3 })]);
  await vi.waitFor(() => expect(smtp.mails.filter((m) => m.includes('typo-123@in.test.local')).length).toBe(1), 5000);
});

it('deletes old sign-ins, records of AI calls and mail that belongs to nobody', async () => {
  const db = new pg.Client({ connectionString: s.adminDbUrl });
  await db.connect();
  const count = async (sql: string) => Number((await db.query(sql)).rows[0].count);
  try {
    const { rows } = await db.query('SELECT user_id FROM platform.login_identities WHERE tenant_id = $1', [TENANT]);
    for (const [name, expires] of [['old', `now() - interval '31 days'`], ['recent', `now() - interval '2 days'`]] as const) {
      await db.query(`INSERT INTO platform.sessions (token_hash, user_id, tenant_id, expires_at) VALUES ($1, $2, $3, ${expires})`, [Buffer.from(name), rows[0].user_id, TENANT]);
    }
    for (const age of ['14 months', '2 months']) {
      await db.query(
        `INSERT INTO llm_calls (tenant_id, task, provider, model, prompt_version, outcome, created_at) VALUES ($1, 'test', 'p', 'm', '1', 'ok', now() - $2::interval)`,
        [TENANT, age],
      );
    }
    const storage = s.get(StorageService);
    const mine = `raw/${TENANT}/2026/01/${crypto.randomUUID()}.eml`;
    await storage.putObject(mine, 'kept', 'message/rfc822');
    await storage.putObject(`llm/${TENANT}/answer.json`, '{}', 'application/json');

    const { rows: before } = await db.query(`SELECT count(*) FROM platform.sessions WHERE expires_at > now()`);
    // The storage gives files their date, so the day of the clean-up moves instead.
    await s.get(MaintenanceProcessor).forgetOld(Date.now() + 91 * 86_400_000);
    expect(await count(`SELECT count(*) FROM platform.sessions WHERE token_hash = 'old'`)).toBe(0);
    expect(await count(`SELECT count(*) FROM platform.sessions WHERE token_hash = 'recent'`)).toBe(1);
    expect(await count(`SELECT count(*) FROM platform.sessions WHERE expires_at > now()`)).toBe(Number(before[0].count));
    expect(await count(`SELECT count(*) FROM llm_calls WHERE task = 'test'`)).toBe(1);

    const s3 = new S3Client({ endpoint: process.env.S3_ENDPOINT, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' } });
    const left = (Prefix: string) => s3.send(new ListObjectsV2Command({ Bucket: 'cd-test', Prefix })).then((r) => (r.Contents ?? []).map((o) => o.Key));
    expect(await left('quarantine/')).toEqual([]);
    expect(await left('llm/')).toEqual([]);
    // A customer's own mail stays until the customer deletes it.
    expect(await left('raw/')).toContain(mine);
  } finally {
    await db.end();
  }
});

it('refuses a database login that passes the walls between customers', async () => {
  await expect(refuseUnsafeLogin(s.adminDbUrl)).rejects.toThrow(/cd_app/);
  await expect(refuseUnsafeLogin(process.env.DATABASE_URL!)).resolves.toBeUndefined();
});

it('finishes the work it has started before it closes the database', async () => {
  // Last in this file: it stops the whole app.
  let ended: unknown = 'not run';
  let started = () => undefined as void;
  const running = new Promise<void>((r) => (started = r));
  vi.spyOn(s.get(AlertsService), 'runFor').mockImplementation(async () => {
    started();
    await new Promise((r) => setTimeout(r, 1500));
    ended = await s.get(PlatformService).listActiveTenants().then((t) => t.length, (e: unknown) => e);
  });
  await s.app.get(getQueueToken(QUEUES.MAINTENANCE)).add('alerts.email', {});
  await running;
  await s.stopApp();
  expect(ended).toBe(1);
}, 30_000);
