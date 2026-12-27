import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { getConfig } from '../src/common/config.js';
import { RedisIoAdapter } from '../src/modules/events/redis-io.adapter.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { FinalError } from '../src/modules/understanding/final-error.js';
import { PipelineFailureService } from '../src/modules/understanding/pipeline-failure.service.js';
import { QUEUES } from '../src/modules/understanding/pipeline.constants.js';
import { SidecarClient } from '../src/modules/understanding/sidecar.client.js';
import { QuotationsService } from '../src/modules/quotations/quotations.service.js';
import { WorkspaceController } from '../src/modules/workspace/workspace.controller.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { enoughOfTheMinute, type Stack, TENANT, startStack } from './harness.js';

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

describe('a failed job without a failed request', () => {
  it('is run again, not thrown away', async () => {
    const { rfq } = await s.quoteFor({ from: 'pat@harbor.test', subject: 'Notify', body: `${LINE}\nno ${Date.now()}` });
    const rfqId = (rfq.rfq ?? rfq).id as string;
    const queue = s.app.get<Queue>(getQueueToken(QUEUES.NOTIFY));
    const spy = vi.spyOn(s.get(QuotationsService), 'runNotifyDraft').mockRejectedValue(new Error('no'));
    const job = await queue.add('notify.draft', { tenantId: TENANT, entityId: rfqId, requestId: 'r' }, { attempts: 1, jobId: `again-${rfqId}` });
    await until('the job to fail', () => job.isFailed());
    spy.mockRestore();
    await s.api('post', `/v1/admin/failed-jobs/${QUEUES.NOTIFY}/${encodeURIComponent(job.id!)}/retry`).expect(201);
    await until('the job to finish', () => job.isCompleted());
  });
});

describe('reading an email again after the model was away', () => {
  type Classified = { requests: Array<Record<string, unknown> & { summary: string; attachmentIds: string[] }> };
  /** The model is away for the first try, and then finds two requests in the email. */
  const awayThenTwo = () => {
    const llm = s.get(LlmService);
    const run = llm.run.bind(llm);
    let away = true;
    llm.run = (async (task: string, input: never, opts: never) => {
      if (task !== 'classify') return run(task as never, input, opts);
      if (away) throw new FinalError('model away');
      const res = (await run(task as never, input, opts)) as { output: Classified };
      const first = res.output.requests[0]!;
      res.output.requests = [
        { ...first, summary: 'Job A' },
        { ...first, summary: 'Job B', attachmentIds: [] },
      ];
      return res;
    }) as never;
    return { back: () => (away = false), restore: () => (llm.run = run as never) };
  };
  const rfqsOf = (subject: string) =>
    tenancy.withTenant(TENANT, (tx) => tx.rfq.findMany({ where: { message: { subject } }, orderBy: { split_index: 'asc' } }));

  it('finds every request in it, and keeps the quote it answers', async () => {
    const { quote } = await s.quoteFor({ from: 'pat@harbor.test', subject: 'Before', body: `${LINE}\nref ${Date.now()}` });
    const model = awayThenTwo();
    try {
      const subject = `Two jobs ${quote.quote_number}`;
      await s.sendMail({ from: 'pat@harbor.test', subject, body: `Job A and Job B\n${LINE}` });
      const failed = await until('the failed request', async () => (await rfqsOf(subject)).find((r) => r.status === 'failed'));
      expect(failed.related_quote_id).toBe(quote.id);
      model.back();
      await s.api('post', `/v1/rfqs/${failed.id}/retry`).expect(201);
      const both = await until('both requests', async () => {
        const found = await rfqsOf(subject);
        return found.length === 2 && found.every((r) => r.stage !== 'intake.receive') && found;
      });
      expect(both[0]!.id).toBe(failed.id);
      expect(both.map((r) => r.related_quote_id)).toEqual([quote.id, quote.id]);
      await until('both drafts', () =>
        tenancy.withTenant(TENANT, async (tx) => (await tx.quotation.count({ where: { rfq_id: { in: both.map((r) => r.id) } } })) === 2),
      );

      // Reading one of them once more leaves the other alone.
      // Refused while its last job is still finishing.
      await until('the replay', async () => (await s.api('post', `/v1/admin/rfqs/${both[0]!.id}/replay`, { fromStage: 'understand.classify' })).status === 201);
      await until('the first again', async () => {
        const r = (await rfqsOf(subject))[0]!;
        return !['intake.receive', 'understand.classify'].includes(r.stage);
      });
      expect(await rfqsOf(subject)).toHaveLength(2);
    } finally {
      model.restore();
    }
  });

  it('keeps the customer a rep chose for an upload', async () => {
    const customer = await tenancy.withTenant(TENANT, (tx) => tx.customer.findFirstOrThrow({ where: { name: 'Harbor Supply' } }));
    const message = await tenancy.withTenant(TENANT, async (tx) => {
      const mailbox = await tx.mailbox.findFirstOrThrow();
      return tx.message.create({
        data: { tenant_id: TENANT, mailbox_id: mailbox.id, channel: 'UPLOAD', sender_address: 'rep@acme.test', subject: 'Chosen', body_text: LINE, raw_key: 'none', received_at: new Date() },
      });
    });
    await s.get(PipelineFailureService).handleFinalFailure(
      { name: 'understand.classify', data: { tenantId: TENANT, entityId: message.id, presetCustomerId: customer.id }, attemptsMade: 1 },
      new Error('away'),
    );
    expect((await rfqsOf('Chosen'))[0]).toMatchObject({ status: 'failed', customer_id: customer.id });
  });
});

describe('a file that cannot be read', () => {
  const locked = (name: string) => {
    const sidecar = s.get(SidecarClient);
    const parse = sidecar.parseAttachment.bind(sidecar);
    return vi.spyOn(sidecar, 'parseAttachment').mockImplementation(async (p) => {
      if (p.filename === name) throw new FinalError(`The attachment “${name}” is damaged, protected or too large to read.`);
      return parse(p);
    });
  };

  it('does not hold up what the email says, and the rep is told', async () => {
    const spy = locked('locked.csv');
    try {
      const { version } = await s.quoteFor({
        from: 'pat@harbor.test',
        subject: 'Locked file',
        body: '35 ea 1/2-13 hex nut 316 ss',
        attachments: [{ name: 'locked.csv', content: 'x' }],
      });
      expect(version.lines).toHaveLength(1);
      const told = version.exceptions.find((e: { code: string }) => e.code === 'FILE_NOT_READ');
      expect(told?.message).toContain('locked.csv');
      // Still there after a change to the quote.
      const saved = await tenancy.withTenant(TENANT, (tx) => tx.quoteVersion.findUniqueOrThrow({ where: { id: version.id } }));
      expect((saved.header as { fileProblems?: string[] }).fileProblems).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails the request when there is nothing else to read', async () => {
    const spy = locked('only.csv');
    try {
      await s.sendMail({ from: 'pat@harbor.test', subject: 'Only a file', body: 'See attached', attachments: [{ name: 'only.csv', content: 'y' }] });
      const failed = await until('the failure', async () => {
        const r = await rfqFor('Only a file');
        return r.status === 'failed' && r;
      });
      expect((await s.api('get', `/v1/rfqs/${failed.id}`).expect(200)).body.failureReason).toContain('only.csv');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a part number and a change to it', () => {
  it('goes to the rep', async () => {
    const { version } = await s.quoteFor({
      from: 'pat@harbor.test',
      subject: 'Changed part',
      body: 'See attached',
      attachments: [{ name: 'c.csv', content: 'Qty,Part Number,Description\n5,HN-050-316,hex nut drilled\n6,HN-050-316,hex nut' }],
    });
    expect(version.lines.map((l: { catalog_item_id: string | null }) => l.catalog_item_id !== null)).toEqual([false, true]);
  });
});

describe('limits', () => {
  it('stop guessing at the door, for the sender only', async () => {
    const server = s.app.getHttpServer();
    await enoughOfTheMinute();
    const codes: number[] = [];
    for (let i = 0; i < 70; i++) {
      codes.push((await request(server).get(`/v1/buyer-links/${'x'.repeat(40)}${i}`)).status);
    }
    expect(codes[0]).toBe(404);
    expect(codes.at(-1)).toBe(429);
    await s.api('get', '/v1/rfqs').expect(200);
  });

  it('do not sign out an office that opens many pages from one address', async () => {
    for (let i = 0; i < 80; i++) await s.api('get', '/v1/auth/me').expect(200);
    // Asked on every page load too.
    for (let i = 0; i < 80; i++) await s.api('get', '/v1/auth/tenants').expect(200);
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
    expect(res.body.failureReason).toMatch(/limit for reading/);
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

    // Reps who see only their own requests do not see an answer to a quote here: it may be a colleague's.
    const limited = { tenantId: TENANT, userId: crypto.randomUUID(), role: 'rep' } as never;
    const list = async () => (await s.get(WorkspaceController).unreadMail(limited)).items.map((i) => i.subject);
    await tenancy.withTenant(TENANT, (tx) => tx.tenantSettings.updateMany({ data: { rep_view_all: false } }));
    expect(await list()).toEqual(['Outage order']);
    await tenancy.withTenant(TENANT, (tx) => tx.message.update({ where: { id: message.id }, data: { in_reply_to: '<earlier@test>' } }));
    expect(await list()).toEqual([]);
    await tenancy.withTenant(TENANT, (tx) => tx.message.update({ where: { id: message.id }, data: { in_reply_to: null, body_text: `${body} as on Q-2026-000001` } }));
    expect(await list()).toEqual([]);
    await tenancy.withTenant(TENANT, (tx) => tx.message.update({ where: { id: message.id }, data: { body_text: body } }));
    await tenancy.withTenant(TENANT, (tx) => tx.tenantSettings.updateMany({ data: { rep_view_all: true } }));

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
