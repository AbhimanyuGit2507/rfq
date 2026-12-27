import crypto from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import * as OTPAuth from 'otpauth';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { IntakeService } from '../src/modules/intake/intake.service.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { QUEUES } from '../src/modules/understanding/pipeline.constants.js';
import { UnderstandingService } from '../src/modules/understanding/understanding.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
let storage: StorageService;
let tenancy: TenancyService;
let understand: Queue;

const CATALOG = [
  'erp_item_id,sku,name,stock_uom,list_price,standard_cost',
  'I1,HB-050-13-200-304,HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL,EA,1.25,0.55',
].join('\n');

const until = async <T>(what: string, probe: () => Promise<T | null | undefined | false>, tries = 150): Promise<T> => {
  for (let i = 0; i < tries; i++) {
    const found = await probe();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const inTenant: TenancyService['withTenant'] = (t, fn) => tenancy.withTenant(t, fn);

const mime = (body: string, id = `<${crypto.randomUUID()}@test>`) =>
  Buffer.from(
    ['From: buyer@customer.test', 'To: quotes@acme.test', 'Subject: RFQ', `Message-ID: ${id}`, '', body].join('\r\n'),
  );
async function storedMail(body: string, id?: string) {
  const rawKey = `raw/${TENANT}/2027/01/${crypto.randomUUID()}.eml`;
  await storage.putObject(rawKey, mime(body, id), 'message/rfc822');
  const mailbox = await inTenant(TENANT, (tx) => tx.mailbox.findFirstOrThrow({ where: { kind: 'redirect' } }));
  return { tenantId: TENANT, mailboxId: mailbox.id, channel: 'REDIRECT', rawKey, requestId: 'r' };
}
/** Earlier requests may still be queueing their later stages, so only a new message is lost. */
function loseNextMessage(queue: Queue): void {
  const add = queue.add.bind(queue);
  let lost = false;
  vi.spyOn(queue, 'add').mockImplementation(async (name, data, opts) => {
    if (name !== 'understand.classify' || lost) return add(name, data, opts);
    lost = true;
    throw new Error('redis is away');
  });
}
const signed = (server: unknown, payload: { recipient: string; rawMimeBase64: string }) =>
  request(server as never)
    .post('/v1/webhooks/inbound-mail')
    .set(
      'X-Webhook-Signature',
      crypto.createHmac('sha256', 'test-webhook-secret').update(`${payload.recipient}|${payload.rawMimeBase64}`).digest('hex'),
    )
    .send(payload);

beforeAll(async () => {
  s = await startStack();
  storage = s.get(StorageService);
  tenancy = s.get(TenancyService);
  understand = s.app.get(getQueueToken(QUEUES.UNDERSTAND));
  await s.importCatalog(CATALOG);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => s?.close());

describe('request size', () => {
  it('takes a mail with a large attachment on the mail route only', async () => {
    const big = Buffer.alloc(12 * 1024 * 1024, 'a').toString('base64');
    await signed(s.app.getHttpServer(), { recipient: 'nobody@in.test.local', rawMimeBase64: big }).expect(200);
    // Unsigned callers do not get the large limit.
    await request(s.app.getHttpServer())
      .post('/v1/webhooks/inbound-mail')
      .send({ recipient: 'nobody@in.test.local', rawMimeBase64: big })
      .expect(413);
    await s.api('post', '/v1/rfqs/upload', { files: [{ filename: 'x'.repeat(300_000), mimeType: 'a', sizeBytes: 1 }] }).expect(413);
  });

  it('takes a catalog of more than 100 KB', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `B${i},SKU-BULK-${i},BULK ITEM ${i} NOT FOR MATCHING,EA,1.00,0.50`);
    await s.api('post', '/v1/catalog/imports', { csvText: [CATALOG, ...rows].join('\n'), mode: 'delta' }).expect(201);
  });
});

describe('uploads', () => {
  it('refuses a storage key from another tenant', async () => {
    const other = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const storageKey = `att/${other}/2027/01/${attachmentId}-secret.csv`;
    await storage.putObject(storageKey, 'secret', 'text/csv');
    const res = await s
      .api('post', `/v1/rfqs/upload/${crypto.randomUUID()}/complete`, {
        files: [{ attachmentId, filename: 'secret.csv', mimeType: 'text/csv', sizeBytes: 6, storageKey }],
      })
      .expect(400);
    expect(res.body.error.message).toMatch(/does not belong/);
  });

  it('queues the request on the second try when the first could not reach the queue', async () => {
    const init = await s.api('post', '/v1/rfqs/upload', { files: [{ filename: 'a.csv', mimeType: 'text/csv', sizeBytes: 60 }] }).expect(201);
    const up = init.body.uploads[0];
    await storage.putObject(up.storageKey, 'Qty,UOM,Description\n5,EA,hex bolt 1/2-13 x 2 304\n', 'text/csv');
    const body = { files: [{ attachmentId: up.attachmentId, filename: 'a.csv', mimeType: 'text/csv', sizeBytes: 60, storageKey: up.storageKey }] };
    const url = `/v1/rfqs/upload/${init.body.uploadId}/complete`;

    const queue = (s.get(IntakeService) as unknown as { understandQueue: Queue }).understandQueue;
    loseNextMessage(queue);
    await s.api('post', url, body).expect(500);
    const second = await s.api('post', url, body).expect(201);
    const rfq = await until('the RFQ', () =>
      inTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { message_id: second.body.messageId } })),
    );
    expect(rfq.failure_code).toBeNull();
  });
});

describe('mail intake after a queue failure', () => {
  it('hands the same message on instead of closing it as its own duplicate', async () => {
    const intake = s.get(IntakeService);
    const job = await storedMail('6 ea hex bolt 1/2-13 x 2 304 SS please');
    const queue = (intake as unknown as { understandQueue: Queue }).understandQueue;
    loseNextMessage(queue);
    await expect(intake.processRawMime(job)).rejects.toThrow(/redis is away/);

    const retry = await intake.processRawMime(job);
    expect(retry.duplicate).toBe(false);
    const rfqs = await until('the RFQ', async () => {
      const found = await inTenant(TENANT, (tx) => tx.rfq.findMany({ where: { message: { raw_key: job.rawKey } } }));
      return found.length > 0 && found;
    });
    expect(rfqs.map((r) => r.failure_code)).toEqual([null]);
  });

  it('picks up a lost original when the buyer sends the message again, and still flags the copy', async () => {
    const intake = s.get(IntakeService);
    const body = '7 ea hex bolt 1/2-13 x 2 304 SS please';
    const queue = (intake as unknown as { understandQueue: Queue }).understandQueue;
    loseNextMessage(queue);
    const first = await storedMail(body);
    await expect(intake.processRawMime(first)).rejects.toThrow();
    const second = await intake.processRawMime(await storedMail(body));
    expect(second.duplicate).toBe(true);
    await until('the original RFQ', () =>
      inTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { message: { raw_key: first.rawKey }, failure_code: null } })),
    );
  });
});

describe('a job that runs out of retries', () => {
  it('marks the RFQ failed with a reason and notifies, and a replay then completes it', async () => {
    const svc = s.get(UnderstandingService);
    const llm = (svc as unknown as { llm: LlmService }).llm;
    const real = llm.run.bind(llm);
    const spy = vi.spyOn(llm, 'run').mockImplementation(async (task, input, opts) => {
      if (task === 'classify') throw new Error('model is away');
      return real(task, input, opts);
    });
    const job = await storedMail('8 ea hex bolt 1/2-13 x 2 304 SS please');
    const intake = s.get(IntakeService);
    const queue = (intake as unknown as { understandQueue: Queue }).understandQueue;
    const add = queue.add.bind(queue);
    // Same job with one quick retry instead of five slow ones. Earlier requests may still be queueing their later stages.
    vi.spyOn(queue, 'add').mockImplementation((name, data, opts) => add(name, data, name === 'understand.classify' ? { ...opts, attempts: 2, backoff: 50 } : opts));
    const { messageId } = await intake.processRawMime(job);

    const rfq = await until('the failed RFQ', () =>
      inTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { message_id: messageId, status: 'failed' }, include: { stage_runs: true } })),
    );
    expect(rfq.failure_code).toBe('understand.classify.failed');
    expect(rfq.stage_runs).toMatchObject([{ status: 'failed', attempt: 2, error: { message: 'model is away' } }]);
    const notes = await inTenant(TENANT, (tx) => tx.notification.findMany({ where: { kind: 'rfq.failed' } }));
    expect(notes.map((n) => n.payload)).toEqual([expect.objectContaining({ rfqId: rfq.id, reason: 'The message could not be read.' })]);
    const failedJobs = await s.api('get', '/v1/admin/failed-jobs').expect(200);
    expect(failedJobs.body.items.some((j: { entityId: string }) => j.entityId === messageId)).toBe(true);

    spy.mockRestore();
    await s.api('post', `/v1/admin/rfqs/${rfq.id}/replay`, { fromStage: 'understand.classify' }).expect(201);
    const done = await until('the replayed draft', () =>
      inTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { id: rfq.id, stage: 'notify.draft' }, include: { lines: true } })),
    );
    expect(done.failure_code).toBeNull();
    expect(done.lines).toHaveLength(1);
    expect(await inTenant(TENANT, (tx) => tx.rfq.count({ where: { message_id: messageId } }))).toBe(1);
  });
});

describe('replay', () => {
  it.each(['understand.parse', 'customers.resolve', 'match.lines', 'price.draft'])(
    'from %s drafts a new quote, even straight after the first run',
    async (fromStage) => {
      const { quote } = await s.quoteFor({
        from: 'buyer@customer.test',
        subject: `Replay ${fromStage}`,
        body: `9 ea hex bolt 1/2-13 x 2 304 SS\nfor job ${fromStage}`,
      });
      const rfqId = quote.rfq_id as string;
      const lines = await inTenant(TENANT, (tx) => tx.rfqLine.count({ where: { rfq_id: rfqId } }));
      for (let round = 0; round < 2; round++) {
        await until('the queue to settle', async () => {
          const r = await s.api('post', `/v1/admin/rfqs/${rfqId}/replay`, { fromStage });
          if (r.status !== 201 && r.status !== 409) throw new Error(`Replay answered ${r.status}: ${r.text}`);
          return r.status === 201;
        });
        await until('the new draft', () =>
          inTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { id: rfqId, stage: 'notify.draft', status: 'drafted' } })),
        );
      }
      const after = await inTenant(TENANT, (tx) =>
        Promise.all([
          tx.quotation.findMany({ where: { rfq_id: rfqId } }),
          tx.rfqLine.count({ where: { rfq_id: rfqId } }),
        ]),
      );
      expect(after[0]).toHaveLength(1);
      expect(after[0][0]!.id).not.toBe(quote.id);
      expect(after[1]).toBe(lines);
    },
  );

  it('keeps the draft when the replay cannot be queued', async () => {
    const { quote } = await s.quoteFor({ from: 'buyer@customer.test', subject: 'Keep me', body: '11 ea hex bolt 1/2-13 x 2 304 SS' });
    const match = s.app.get<Queue>(getQueueToken(QUEUES.MATCH));
    await until('the queue to settle', async () => (await match.getActiveCount()) === 0);
    vi.spyOn(match, 'add').mockRejectedValue(new Error('redis is away'));
    await s.api('post', `/v1/admin/rfqs/${quote.rfq_id}/replay`, { fromStage: 'match.lines' }).expect(500);
    expect(await inTenant(TENANT, (tx) => tx.quotation.findUnique({ where: { id: quote.id } }))).not.toBeNull();
  });
});

describe('second factor', () => {
  const email = 'mfa@acme.test';
  const password = 'MfaPass12345!';
  let secret: string;
  const code = (sec: string, at = Date.now()) =>
    new OTPAuth.TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(sec) }).generate({ timestamp: at });
  const wrong = (sec: string) => {
    const near = [-1, 0, 1, 2].map((n) => code(sec, Date.now() + n * 30_000));
    return ['000000', '111111', '222222', '333333', '444444'].find((c) => !near.includes(c))!;
  };
  const login = () => request(s.app.getHttpServer()).post('/v1/auth/login').send({ email, password }).expect(200);
  const verify = (pendingToken: string, c: string) =>
    request(s.app.getHttpServer()).post('/v1/auth/mfa').send({ pendingToken, code: c });

  it('needs the existing authenticator before it can be replaced', async () => {
    const userId = crypto.randomUUID();
    const auth = s.get(AuthService);
    await inTenant(TENANT, (tx) => tx.user.create({ data: { id: userId, tenant_id: TENANT, name: 'M', email, role: 'admin' } }));
    await s.get(PlatformService).createIdentity(userId, TENANT, email, await auth.hashPassword(password));
    const signedIn = await login();
    const call = (body: object) =>
      request(s.app.getHttpServer())
        .post('/v1/auth/mfa/confirm')
        .set('Cookie', signedIn.headers['set-cookie'] as unknown as string[])
        .set('X-CSRF-Token', signedIn.body.csrfToken)
        .send(body);
    secret = new OTPAuth.Secret({ size: 20 }).base32;
    const next = new OTPAuth.Secret({ size: 20 }).base32;
    await call({ secretBase32: secret, code: code(secret), password }).expect(201);
    await call({ secretBase32: next, code: code(next) }).expect(403);
    await call({ secretBase32: next, code: code(next), currentCode: wrong(secret) }).expect(403);
    await call({ secretBase32: next, code: code(next), currentCode: code(secret) }).expect(201);
    secret = next;
  });

  it('stops guesses per sign-in, and across sign-ins', async () => {
    const first = (await login()).body.pendingToken;
    for (let i = 0; i < 5; i++) await verify(first, wrong(secret)).expect(401);
    // The right code no longer helps this sign-in.
    await verify(first, code(secret)).expect(401);
    const second = (await login()).body.pendingToken;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await verify(second, wrong(secret))).status);
    statuses.push((await verify((await login()).body.pendingToken, code(secret))).status);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('suspended tenant', () => {
  it('loses access with the next request', async () => {
    await s.api('get', '/v1/auth/me').expect(200);
    const url = new URL(process.env.DATABASE_URL!);
    url.username = 'postgres';
    url.password = 'pg';
    const root = new pg.Client({ connectionString: url.toString() });
    await root.connect();
    try {
      await root.query(`UPDATE platform.tenants SET status = 'suspended' WHERE id = $1`, [TENANT]);
      await s.api('get', '/v1/auth/me').expect(401);
      await root.query(`UPDATE platform.tenants SET status = 'active' WHERE id = $1`, [TENANT]);
      await s.api('get', '/v1/auth/me').expect(200);
    } finally {
      await root.end();
    }
  });
});

it('leaves no job stuck in the understanding queue', async () => {
  await until('the queue to drain', async () => (await understand.getJobCountByTypes('active', 'waiting', 'delayed')) === 0);
});
