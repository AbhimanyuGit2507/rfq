import { getQueueToken } from '@nestjs/bullmq';
import { type Queue, UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PlanService } from '../src/modules/billing/plan.service.js';
import { HealthService } from '../src/modules/health/health.service.js';
import { RecoveryService } from '../src/modules/admin/recovery.service.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { OperatorAlarms } from '../src/modules/operator/alarms.service.js';
import { OperatorService } from '../src/modules/operator/operator.service.js';
import { QuotationsService } from '../src/modules/quotations/quotations.service.js';
import { RedisService } from '../src/modules/redis/redis.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { SidecarClient } from '../src/modules/understanding/sidecar.client.js';
import { UnderstandingService } from '../src/modules/understanding/understanding.service.js';
import { QUEUES } from '../src/modules/understanding/pipeline.constants.js';
import { type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const queue = (name: string) => s.get<Queue>(getQueueToken(name) as never);
const LATER = 20 * 60_000;

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const found = await probe();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const rfqCalled = (subject: string) => inTenant((tx) => tx.rfq.findFirst({ where: { message: { subject } } }));
const drafted = (subject: string) => until(`the draft of ${subject}`, async () => ((await rfqCalled(subject))?.status === 'drafted' ? rfqCalled(subject) : null));

/** Redis comes back without the jobs of one queue. */
async function loseJobs(name: string, send: () => Promise<unknown>): Promise<void> {
  await queue(name).pause();
  await send();
  const jobs = await until('the job', async () => {
    const waiting = await queue(name).getJobs(['waiting', 'prioritized', 'delayed']);
    return waiting.length > 0 && waiting;
  });
  for (const j of jobs) await j.remove();
  await queue(name).resume();
}
const mail = (subject: string, qty: number) => s.deliver({ from: 'buyer@newco.test', subject, body: `Please quote\n${qty} EA HB-304\n` });

beforeAll(async () => {
  s = await startStack({ LLM_DAILY_CALL_LIMIT: '400', SENDER_HOURLY_LIMIT: '12' });
  await s.importCatalog(['erp_item_id,sku,name,stock_uom,list_price', 'I1,HB-304,HEX BOLT 1/2-13 x 2 304 STAINLESS,EA,1.25'].join('\n'));
});
afterAll(async () => s?.close());

it('reads mail whose jobs were lost, at whatever step that happened', async () => {
  await loseJobs(QUEUES.INTAKE, () => mail('Lost on arrival', 11));
  await loseJobs(QUEUES.UNDERSTAND, () => mail('Lost before reading', 12));
  await loseJobs(QUEUES.MATCH, () => mail('Lost before matching', 13));
  // Nothing is touched while it may still be on its way.
  expect(await s.get(RecoveryService).recover(TENANT)).toBe(0);
  expect(await s.get(RecoveryService).recover(TENANT, { now: Date.now() + LATER })).toBe(3);
  await drafted('Lost on arrival');
  await drafted('Lost before reading');
  await drafted('Lost before matching');
  expect(await s.get(RecoveryService).recover(TENANT, { now: Date.now() + LATER })).toBe(0);
});

it('reads mail again that a restored database does not know', async () => {
  await s.deliver({ from: 'buyer@newco.test', subject: 'Out of office', body: 'Back on Monday', headers: ['Auto-Submitted: auto-replied'] });
  const known = () => inTenant((tx) => tx.message.findFirst({ where: { subject: 'Out of office' } }));
  const { id } = await until('the message', known);
  await inTenant(async (tx) => {
    await tx.rfq.deleteMany({ where: { message_id: id } });
    await tx.messageFingerprint.deleteMany({ where: { message_id: id } });
    await tx.message.delete({ where: { id } });
  });
  expect(await s.get(RecoveryService).recover(TENANT, { now: Date.now() + LATER })).toBe(1);
  await until('the message', known);
});

it('lets a rep run a request again that got stuck, and not one that is being read', async () => {
  await loseJobs(QUEUES.CUSTOMERS, () => mail('Stuck', 14));
  const stuck = await until('the request', () => rfqCalled('Stuck'));
  await s.api('post', `/v1/rfqs/${stuck.id}/retry`).expect(201);
  await drafted('Stuck');

  await queue(QUEUES.MATCH).pause();
  await mail('On its way', 15);
  const waiting = await until('the request', async () => ((await rfqCalled('On its way'))?.status === 'extracted' ? rfqCalled('On its way') : null));
  await until('its job', async () => (await queue(QUEUES.MATCH).getJobs(['waiting', 'prioritized'])).length > 0);
  await s.api('post', `/v1/rfqs/${waiting.id}/retry`).expect(409);
  await queue(QUEUES.MATCH).resume();
  await drafted('On its way');
});

it('keeps what comes in over the daily limit, and reads it when there is room', async () => {
  // A model whose price is not known still counts.
  await inTenant((tx) =>
    tx.llmCall.create({ data: { tenant_id: TENANT, task: 'extract_lines', provider: 'gemini', model: 'some-new-model', prompt_version: 'v1', input_tokens: 20_000_000, output_tokens: 0, outcome: 'ok' } }),
  );
  const raise = vi.spyOn(s.get(OperatorAlarms), 'raise').mockResolvedValue();
  await mail('Over the limit', 16);
  const held = await until('the hold', async () => ((await rfqCalled('Over the limit'))?.status === 'failed' ? rfqCalled('Over the limit') : null));
  expect(held.failure_code).toBe('limit.reached');
  expect(raise).toHaveBeenCalledWith(expect.stringContaining('ai-limit'), expect.any(String), expect.any(Array), expect.any(String));
  expect((await s.api('get', '/v1/rfqs?tab=to_review').expect(200)).body.items.map((r: { subject: string }) => r.subject)).toContain('Over the limit');
  await s.get(PlanService).readKeptMail(TENANT);
  expect((await rfqCalled('Over the limit'))!.status).toBe('failed');
  await inTenant((tx) => tx.llmCall.deleteMany({ where: { model: 'some-new-model' } }));
  await s.get(PlanService).readKeptMail(TENANT);
  await drafted('Over the limit');
  raise.mockRestore();
});

it('does not pay twice for what was read before a failure', async () => {
  const provider = (s.get(LlmService) as unknown as { primary: { invoke: (p: { schemaName: string }) => Promise<unknown> } }).primary;
  const real = provider.invoke.bind(provider);
  const asked: string[] = [];
  let broken = true;
  vi.spyOn(provider, 'invoke').mockImplementation(async (p) => {
    asked.push(p.schemaName);
    if (p.schemaName === 'extract_header' && broken) {
      broken = false;
      throw new Error('the model went away');
    }
    return real(p);
  });
  await s.deliver({ from: 'buyer@newco.test', subject: 'Two files', body: 'Please quote the attached.', attachments: [{ name: 'list.csv', content: 'Item,Qty\nHex bolt 304,17\nHex bolt 316,18\n' }] });
  await drafted('Two files');
  vi.restoreAllMocks();
  expect(asked.filter((t) => t === 'map_columns')).toHaveLength(1);
  expect(asked.filter((t) => t === 'extract_header').length).toBeGreaterThan(1);
});

it('does not read a flood of mail from one stranger', async () => {
  for (let i = 0; i < 14; i++) await s.deliver({ from: 'flood@stranger.test', subject: `Flood ${i}`, body: `Please quote\n${100 + i} EA HB-304\n` });
  await until('the flood', async () => (await inTenant((tx) => tx.rfq.count({ where: { message: { sender_address: 'flood@stranger.test' } } }))) >= 14);
  const held = await until('the hold', () => inTenant((tx) => tx.rfq.findFirst({ where: { failure_code: 'sender.limit' }, include: { message: true } })));
  expect(await inTenant((tx) => tx.rfq.count({ where: { failure_code: 'sender.limit' } }))).toBe(2);
  expect((await s.api('get', `/v1/rfqs/${held.id}`).expect(200)).body.failureReason).toMatch(/12 emails within an hour/);
  await s.api('post', `/v1/rfqs/${held.id}/retry`).expect(201);
  await drafted(held.message.subject!);
});

it('raises an alarm when a part stops, and takes it back', async () => {
  const raised: string[] = [];
  const alarms = s.get(OperatorAlarms);
  vi.spyOn(alarms, 'raise').mockImplementation(async (key) => void raised.push(key));
  const clear = vi.spyOn(alarms, 'clear');
  const reader = vi.spyOn(s.get(SidecarClient), 'health').mockResolvedValue({ ok: false });
  const health = s.get(HealthService);
  await health.watch();
  await health.watch();
  expect(raised).not.toContain('reader');
  await health.watch();
  expect(raised).toContain('reader');
  reader.mockResolvedValue({ ok: true });
  await health.watch();
  expect(clear).toHaveBeenCalledWith('reader');

  await s.get(RedisService).getClient().set('ai:refused', 'Groq HTTP 401', 'EX', 60);
  await health.watch();
  expect(raised).toContain('ai-key');

  for (let i = 0; i < 5; i++) await health.started();
  await health.watch();
  expect(raised).toContain('worker-restarts');
  expect(raised).not.toContain('backlog');

  await queue(QUEUES.RULES).pause();
  const old = await queue(QUEUES.RULES).add('rules.check', {}, { timestamp: Date.now() - 45 * 60_000, jobId: 'old' });
  await health.watch();
  expect(raised).toContain('backlog');
  await old.remove();
  await queue(QUEUES.RULES).resume();
  vi.restoreAllMocks();
});

it('keeps the mail of a paused workspace and reads it when it is let back in', async () => {
  const op = s.get(OperatorService);
  const by = { id: null as never, name: 'Owner' } as never;
  await op.suspend(by, TENANT, 'Acme Fasteners');
  await mail('Sent during the pause', 21);
  await new Promise((r) => setTimeout(r, 1_500));
  expect(await rfqCalled('Sent during the pause')).toBeNull();
  await op.resume(by, TENANT);
  await drafted('Sent during the pause');
});

it('reads mail again whose first step failed for good', async () => {
  const intake = queue(QUEUES.INTAKE);
  const save = vi.spyOn(s.get(StorageService), 'getObjectBuffer').mockRejectedValue(new UnrecoverableError('storage is away'));
  await mail('Failed on arrival', 22);
  await until('the failure', async () => (await intake.getFailed()).length > 0);
  save.mockRestore();
  expect(await s.get(RecoveryService).recover(TENANT, { now: Date.now() + LATER })).toBe(0);
  expect(await s.get(RecoveryService).recover(TENANT, { now: Date.now() + LATER, failed: true })).toBe(1);
  await drafted('Failed on arrival');
});

it('does not read held flood mail because somebody runs failed work again', async () => {
  const held = await inTenant((tx) => tx.rfq.findFirst({ where: { failure_code: 'sender.limit' } }));
  expect(held).not.toBeNull();
  const op = s.get(OperatorService);
  const before = (await op.workspace(TENANT)) as any;
  expect(before.strangers).toBeGreaterThan(0);
  expect(before.failedWork.map((f: any) => f.id)).not.toContain(held!.id);
  await op.retryFailed({ id: null as never, name: 'Owner' } as never, TENANT);
  expect((await inTenant((tx) => tx.rfq.findUnique({ where: { id: held!.id } })))!.status).toBe('failed');
});

/** Lets nobody through before two have arrived. */
function forTwo() {
  let arrived = 0;
  let open!: () => void;
  const both = new Promise<void>((r) => (open = r));
  return () => {
    if (++arrived === 2) open();
    return both;
  };
}

it('makes one request and one quote when the same work is given out twice', async () => {
  const understanding = s.get(UnderstandingService);
  const llm = s.get(LlmService);
  const ask = llm.run.bind(llm) as (...args: unknown[]) => Promise<never>;
  const read = vi.fn();
  const classified = forTwo();
  let second: Promise<unknown> | undefined;
  vi.spyOn(llm, 'run').mockImplementation((async (...args: unknown[]) => {
    const answer = await ask(...args);
    if (args[0] !== 'classify') return answer;
    read();
    second ??= inTenant((tx) => tx.message.findFirstOrThrow({ where: { subject: 'Given out twice' } })).then((m) =>
      understanding.runClassify({ tenantId: TENANT, messageId: m.id, requestId: 'again' }),
    );
    await classified();
    return answer;
  }) as never);

  const erp = s.get(ErpService);
  const prices = erp.fetchLiveSnapshot.bind(erp);
  const priced = forTwo();
  let again: Promise<unknown> | undefined;
  vi.spyOn(erp, 'fetchLiveSnapshot').mockImplementation(async (...args) => {
    const snapshot = await prices(...args);
    again ??= rfqCalled('Given out twice').then((rfq) => s.get(QuotationsService).runPriceDraft({ tenantId: TENANT, rfqId: rfq!.id, requestId: 'again' }));
    await priced();
    return snapshot;
  });

  try {
    await mail('Given out twice', 21);
    const rfq = await drafted('Given out twice');
    await second;
    await again;
    expect(read).toHaveBeenCalledTimes(2);
    expect(await inTenant((tx) => tx.rfq.count({ where: { message: { subject: 'Given out twice' } } }))).toBe(1);
    expect(await inTenant((tx) => tx.quotation.count({ where: { rfq_id: rfq!.id } }))).toBe(1);
  } finally {
    vi.restoreAllMocks();
  }
});
