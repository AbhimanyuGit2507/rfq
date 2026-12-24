import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { getConfig } from '../src/common/config.js';
import { RedisIoAdapter } from '../src/modules/events/redis-io.adapter.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { FinalError } from '../src/modules/understanding/final-error.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
let tenancy: TenancyService;
const CATALOG = [
  'erp_item_id,sku,name,stock_uom,list_price,standard_cost',
  'I1,HN-050-316,HEX NUT 1/2-13 316 STAINLESS STEEL,EA,1.25,0.55',
].join('\n');
const LINE = '100 ea 1/2-13 hex nut 316 ss';

const until = async <T>(what: string, probe: () => Promise<T | null | undefined | false>): Promise<T> => {
  for (let i = 0; i < 150; i++) {
    const found = await probe();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const rfqFor = (subject: string) =>
  until(subject, async () => {
    const rfqs = await tenancy.withTenant(TENANT, (tx) => tx.rfq.findMany({ where: { message: { subject } }, orderBy: { created_at: 'desc' } }));
    return rfqs[0];
  });

beforeAll(async () => {
  s = await startStack({ LLM_DAILY_CALL_LIMIT: '400' });
  tenancy = s.get(TenancyService);
  await s.importCatalog(CATALOG);
  await s.addCustomer({ erpId: 'C-100', name: 'Harbor Supply', domain: 'harbor.test' });
});
afterAll(async () => s?.close());

describe('the same request sent again', () => {
  const again = { from: 'pat@harbor.test', subject: 'Weekly nuts', body: LINE };

  it('is a copy on the same day, and a person can say it is not', async () => {
    await s.quoteFor(again);
    await s.sendMail(again);
    const copy = await until('the copy', () =>
      tenancy.withTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { failure_code: 'duplicate' } })),
    );
    await s.api('post', `/v1/rfqs/${copy.id}/retry`).expect(201);
    const quote = await until('its own quote', () => tenancy.withTenant(TENANT, (tx) => tx.quotation.findFirst({ where: { rfq_id: copy.id } })));
    expect(quote.status).toBe('draft');
  });

  it('is a new order the week after', async () => {
    await tenancy.withTenant(TENANT, (tx) =>
      tx.messageFingerprint.updateMany({ where: { kind: 'content' }, data: { created_at: new Date(Date.now() - 7 * 86_400_000) } }),
    );
    const { quote } = await s.quoteFor(again);
    expect(quote.status).toBe('draft');
    await s.sendMail(again);
    const copies = await until('the second copy', async () => {
      const n = await tenancy.withTenant(TENANT, (tx) => tx.rfq.count({ where: { failure_code: 'duplicate' } }));
      return n === 1 ? n : null;
    });
    expect(copies).toBe(1);
  });
});

describe('who a request is from', () => {
  it('is not taken from an account number or a quote number a stranger wrote', async () => {
    const { quote } = await s.quoteFor({ from: 'pat@harbor.test', subject: 'Known', body: `${LINE}\n${Math.random()}` });
    const { rfq, version } = await s.quoteFor({
      from: 'someone@stranger.test',
      subject: 'About a quote',
      body: `Same as ${quote.quote_number} please\n${LINE}`,
    });
    const row = (rfq.rfq ?? rfq) as { customer_id: string | null; header: { customerGuess?: { name: string } } };
    expect(row.customer_id).toBeNull();
    expect(row.header.customerGuess?.name).toBe('Harbor Supply');
    expect(version.exceptions.map((e: { code: string }) => e.code)).toContain('CUSTOMER_UNKNOWN');
  });
});

describe('attachments', () => {
  it('are opened even when the model does not mention them', async () => {
    const llm = s.get(LlmService);
    const run = llm.run.bind(llm);
    const spy = (llm.run = (async (task: string, input: { attachments?: Array<{ attachmentId: string }> }, opts: never) => {
      const res = await run(task as never, input, opts);
      if (task === 'classify') {
        const out = res.output as { requests: Array<{ attachmentIds: string[] }> };
        out.requests[0]!.attachmentIds = [input.attachments![0]!.attachmentId];
      }
      return res;
    }) as never);
    expect(spy).toBeDefined();
    try {
      const { version } = await s.quoteFor({
        from: 'pat@harbor.test',
        subject: 'Two files',
        body: 'See attached',
        attachments: [
          { name: 'a.csv', content: 'Qty,Description\n5,1/2-13 hex nut 316 ss' },
          { name: 'b.csv', content: 'Qty,Description\n7,1/2-13 hex nut 316 ss' },
        ],
      });
      expect(version.lines.map((l: { qty: string }) => Number(l.qty)).sort()).toEqual([5, 7]);
    } finally {
      llm.run = run as never;
    }
  });
});

describe('work that gave up', () => {
  it('can be run again by an admin, also when the mail itself was never stored', async () => {
    const storage = s.get(StorageService);
    const spy = vi.spyOn(storage, 'getObjectBuffer').mockRejectedValue(new FinalError('storage away'));
    const mail = { from: 'pat@harbor.test', subject: 'Lost at the door', body: `${LINE} ${Date.now()}` };
    await s.deliver(mail);
    const job = await until('the failed job', async () => {
      const { items } = (await s.api('get', '/v1/admin/failed-jobs').expect(200)).body;
      return items.find((j: { queue: string }) => j.queue === 'intake');
    });
    spy.mockRestore();
    await s.api('post', `/v1/admin/failed-jobs/intake/${encodeURIComponent(job.jobId)}/retry`).expect(201);
    await until('its quote', () =>
      tenancy.withTenant(TENANT, async (tx) => {
        const rfq = await tx.rfq.findFirst({ where: { message: { subject: mail.subject } } });
        return rfq && tx.quotation.findFirst({ where: { rfq_id: rfq.id } });
      }),
    );
  });
});

describe('limits', () => {
  it('stop guessing at the door, for the sender only', async () => {
    const server = s.app.getHttpServer();
    const codes: number[] = [];
    for (let i = 0; i < 70; i++) {
      codes.push((await request(server).get(`/v1/buyer-links/${'x'.repeat(40)}${i}`)).status);
    }
    expect(codes[0]).toBe(404);
    expect(codes.at(-1)).toBe(429);
    await s.api('get', '/v1/rfqs').expect(200);
  });

  it('stop the model once the workspace has used its calls for the day', async () => {
    await tenancy.withTenant(TENANT, (tx) =>
      tx.llmCall.createMany({
        data: Array.from({ length: 400 }, () => ({ tenant_id: TENANT, task: 'classify', provider: 'x', model: 'x', prompt_version: 'v1', outcome: 'ok' })),
      }),
    );
    await s.sendMail({ from: 'pat@harbor.test', subject: 'Over the limit', body: `${LINE} ${Date.now()}` });
    const failed = await until('the request to fail', async () => {
      const r = await tenancy.withTenant(TENANT, (tx) => tx.rfq.findFirst({ where: { message: { subject: 'Over the limit' }, status: 'failed' } }));
      return r;
    });
    const res = await s.api('get', `/v1/rfqs/${failed.id}`).expect(200);
    expect(res.body.failureReason).toMatch(/limit for today/);
    await tenancy.withTenant(TENANT, (tx) => tx.llmCall.deleteMany({ where: { provider: 'x' } }));
    await s.api('post', `/v1/rfqs/${failed.id}/retry`).expect(201);
    await until('its quote', () => tenancy.withTenant(TENANT, (tx) => tx.quotation.findFirst({ where: { rfq_id: failed.id } })));
    expect((await rfqFor('Over the limit')).status).not.toBe('failed');
  });
});

describe('a buyer who writes while the model is down', () => {
  it('is shown to the team, and leaves the list once the email is read', async () => {
    const body = '45 ea 1/2-13 hex nut 316 ss';
    const down = vi.spyOn(s.get(LlmService), 'run').mockRejectedValue(new Error('no answer'));
    const waiting = async () => (await s.api('get', '/v1/today/unread-mail').expect(200)).body.items as Array<{ subject: string; from: string; text: string }>;
    await s.sendMail({ from: 'pat@harbor.test', subject: 'Outage order', body });
    const message = await until('the message', () => tenancy.withTenant(TENANT, (tx) => tx.message.findFirst({ where: { subject: 'Outage order' } })));
    expect(await waiting()).toHaveLength(0); // reading normally takes a moment, so nothing is said yet

    await tenancy.withTenant(TENANT, (tx) => tx.message.update({ where: { id: message.id }, data: { created_at: new Date(Date.now() - 5 * 60_000) } }));
    expect(await waiting()).toMatchObject([{ subject: 'Outage order', from: 'pat@harbor.test', text: expect.stringContaining(body) }]);

    down.mockRestore();
    await rfqFor('Outage order'); // the next attempt gets through by itself
    expect(await waiting()).toHaveLength(0);
  });
});

describe('stopping the server', () => {
  it('closes the event connections once, however many servers use them', async () => {
    const adapter = new RedisIoAdapter(s.app, getConfig().REDIS_URL);
    await adapter.connectToRedis();
    const servers = [adapter.createIOServer(0), adapter.createIOServer(0)] as Array<Parameters<RedisIoAdapter['close']>[0]>;
    await new Promise((r) => setTimeout(r, 300)); // a real server has long finished connecting
    await expect(Promise.all(servers.map((server) => adapter.close(server)))).resolves.toBeDefined();
  });
});
