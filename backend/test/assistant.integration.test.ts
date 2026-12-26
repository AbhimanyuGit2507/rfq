import crypto from 'node:crypto';
import { dummyDistributor, tradingHistory } from '@cd/eval';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { ErpDocumentsService } from '../src/modules/erp/erp-documents.service.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { MoneyService } from '../src/modules/money/money.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';
import { PretendQuickBooks } from './quickbooks-server.js';

/**
 * The assistant with a model that says what the test tells it to. Everything around the model is real: what it may look
 * up, for whom, what becomes of a number it makes up, and that nothing changes before a person confirms it.
 */
const TODAY = new Date().toISOString().slice(0, 10);
type Step = { calls?: Array<{ tool: string; args?: Record<string, string> }>; answer?: string; next?: string[] };
type Input = { question: string; looking_at?: string; tools: Array<{ name: string }>; results: Array<{ tool: string; result: string }>; sent_back?: string; not_for_this_role: string[]; conversation: Array<{ from: string; text: string }> };
type Api = Stack['api'];

const d = dummyDistributor({ items: 600, customers: 60, requests: 0 });
const h = tradingHistory(d, { today: TODAY });
const books = new PretendQuickBooks(d);
let s: Stack;
let script: Array<(input: Input) => Step>;
let seen: Input[];
let rep: Api;
let manager: Api;
let repId: string;
let managerId: string;
/** Three sent quotes: the rep's, the manager's, and one more of the rep's. */
let quotes: Array<{ id: string; number: string; rfqId: string; total: string }>;

const inTenant = <T>(fn: (tx: any) => Promise<T>): Promise<T> => s.get<TenancyService>(TenancyService).withTenant(TENANT, fn as never) as Promise<T>;
const quote = (id: string) => inTenant((tx) => tx.quotation.findUnique({ where: { id } }));

async function person(role: 'rep' | 'manager', name: string): Promise<[string, Api]> {
  const [id, email, password] = [crypto.randomUUID(), `${role}@acme.test`, 'A-long-password-1'];
  await inTenant((tx) => tx.user.create({ data: { id, tenant_id: TENANT, name, email, role } }));
  await s.get(PlatformService).createIdentity(id, TENANT, email, await s.get(AuthService).hashPassword(password));
  const res = await request(s.app.getHttpServer()).post('/v1/auth/login').send({ email, password }).expect(200);
  return [
    id,
    (method, url, body) =>
      request(s.app.getHttpServer())[method](url).set('Cookie', res.headers['set-cookie'] as unknown as string[]).set('X-CSRF-Token', res.body.csrfToken).send(body),
  ];
}

/** Asks, lets the model take the steps given, and waits for the answer. */
async function ask(as: Api, question: string, steps: Array<Step | ((input: Input) => Step)>, more: object = {}) {
  script = steps.map((x) => (typeof x === 'function' ? x : () => x));
  seen = [];
  const { body } = await as('post', '/v1/assistant/questions', { question, ...more }).expect(201);
  for (let i = 0; i < 200; i++) {
    const { messages } = (await as('get', `/v1/assistant/conversations/${body.conversationId}`).expect(200)).body;
    const m = messages.find((x: any) => x.id === body.messageId);
    if (m.status !== 'working') return { ...m, conversationId: body.conversationId };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('No answer');
}
/** What a tool gave the model. */
async function look(as: Api, tool: string, args: Record<string, string> = {}): Promise<any> {
  await ask(as, 'Look', [{ calls: [{ tool, args }] }, { answer: 'Done.' }]);
  const { result } = seen.at(-1)!.results[0]!;
  return result.startsWith('{') || result.startsWith('[') ? JSON.parse(result) : result;
}
const propose = (as: Api, tool: string, args: Record<string, string>) => ask(as, 'Do it', [{ calls: [{ tool, args }] }, { answer: 'It is ready for you to confirm.' }]);
const settle = (as: Api, id: string, to: string) => as('post', `/v1/assistant/actions/${id}`, { as: to });

beforeAll(async () => {
  books.trade(d, h);
  books.install();
  s = await startStack({ ERP_ALLOW_PRIVATE_HOSTS: 'true' });
  const llm = s.get(LlmService) as unknown as { primary: { invoke(p: any): Promise<unknown> } };
  const reads = llm.primary.invoke.bind(llm.primary);
  llm.primary.invoke = async (p) => {
    if (p.schemaName !== 'assistant') return reads(p);
    const input = JSON.parse(p.userPrompt.slice(p.userPrompt.indexOf('\n') + 1)) as Input;
    seen.push(input);
    const step = script.shift()!(input);
    const calls = (step.calls ?? []).map((c) => ({ tool: c.tool, args: Object.entries(c.args ?? {}).map(([key, value]) => ({ key, value })) }));
    return { rawText: JSON.stringify({ calls, answer: step.answer ?? '', next: step.next ?? [] }), inputTokens: 10, outputTokens: 10, costUsd: '0.001' };
  };

  await s.api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'sk_made_up', endUserId: 'end_usr_made_up' } }).expect(201);
  for (let i = 0; i < 240; i++) {
    if ((await inTenant((tx) => tx.syncRun.findMany({ where: { status: 'success', entity: { in: ['catalog', 'customers'] } } }))).length >= 2) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  [managerId, manager] = await person('manager', 'Mia Manager');
  [repId, rep] = await person('rep', 'Rob Rep');

  quotes = [];
  const items = d.items.filter((i) => i.active);
  for (const n of [0, 1, 2]) {
    const buyer = d.customers.filter((c) => c.active)[n]!;
    const { rfq, quote: q } = await s.quoteFor({ from: buyer.contacts[0]!.email, subject: `RFQ ${n}`, body: `Please quote\n${10 + n} ea ${items[n]!.sku}\n` });
    const rfqId = (rfq.rfq ?? rfq).id;
    const owner = n === 1 ? managerId : repId;
    const customer = await inTenant((tx) => tx.customer.findFirst({ where: { erp_customer_id: { contains: buyer.number } } })) ?? (await inTenant((tx) => tx.customer.findFirst({ where: { name: buyer.name } })));
    await inTenant(async (tx) => {
      await tx.rfq.update({ where: { id: rfqId }, data: { owner_user_id: owner } });
      await tx.quotation.update({ where: { id: q.id }, data: { status: 'sent', owner_user_id: owner, customer_id: (customer as any).id } });
    });
    const total = await inTenant((tx) => tx.quoteVersion.findFirst({ where: { quotation_id: q.id } })) as any;
    quotes.push({ id: q.id, number: q.quote_number, rfqId, total: Number(total.total).toFixed(2) });
  }
  await inTenant((tx) => tx.tenantSettings.updateMany({ data: { rep_view_all: false } }));

  await s.api('post', '/v1/money/records', { on: true }).expect(200);
  for (let i = 0; i < 30; i++) {
    await s.get(ErpDocumentsService).refresh(TENANT);
    if ((await s.get(ErpDocumentsService).coverage(TENANT)).kinds.every((k) => k.isComplete)) break;
  }
  await s.get(MoneyService).check(TENANT);
}, 240_000);
afterAll(async () => {
  await s?.close();
  books.uninstall();
});
beforeEach(() => {
  script = [];
});

/** Runs something with the quote in a colleague's hands. */
const asColleagues = async (q: { id: string; rfqId: string }, fn: () => Promise<unknown>) => {
  const give = (to: string) => inTenant(async (tx) => {
    await tx.rfq.update({ where: { id: q.rfqId }, data: { owner_user_id: to } });
    await tx.quotation.update({ where: { id: q.id }, data: { owner_user_id: to } });
  });
  await give(managerId);
  await fn();
  await give(repId);
};

describe('answers', () => {
  it('rest on what was looked up, and link to it', async () => {
    const [q] = quotes;
    const a = await ask(manager, 'How much is it?', [
      { calls: [{ tool: 'quote_details', args: { number: q!.number } }] },
      (i) => ({ answer: `${q!.number} comes to $${JSON.parse(i.results[0]!.result).total}.`, next: ['Who is it for?'] }),
    ]);
    expect(a).toMatchObject({ status: 'done', text: `${q!.number} comes to $${q!.total}.`, unchecked: [], next: ['Who is it for?'], looked: ['a quote'], cards: [] });
    expect(a.sources).toEqual([{ label: q!.number, to: `/rfq/${q!.rfqId}` }]);
  });

  it('are sent back once when a number comes from nowhere, and marked when it stays', async () => {
    const steps = (last: string): Step[] => [{ calls: [{ tool: 'find_quotes', args: { status: 'sent' } }] }, { answer: 'There are 3 quotes, 87% of them late.' }, { answer: last }];
    const better = await ask(manager, 'How many quotes are out?', steps('There are 3 quotes out.'));
    expect(seen[2]!.sent_back).toContain('87%');
    expect(better).toMatchObject({ text: 'There are 3 quotes out.', unchecked: [] });
    const stubborn = await ask(manager, 'How many quotes are out?', steps('There are 3 quotes, 87% late.'));
    expect(stubborn).toMatchObject({ status: 'done', unchecked: ['87%'] });
    // What could not be traced does not become a fact in the next question.
    const later = await ask(manager, 'Sure?', [{ answer: 'Yes, 87%.' }, { answer: 'Yes, 87%.' }], { conversationId: stubborn.conversationId });
    expect(later.unchecked).toEqual(['87%']);
    expect(seen[0]!.conversation.map((m) => m.from)).toEqual(['person', 'assistant']);
  });

  it('may use sums, but only of numbers that were looked up', async () => {
    const a = await ask(manager, 'Together?', [
      { calls: [{ tool: 'find_quotes' }] },
      { calls: [{ tool: 'calculate', args: { sum: `${quotes[0]!.total} + ${quotes[1]!.total}` } }, { tool: 'calculate', args: { sum: '777 * 2' } }] },
      (i) => ({ answer: `Together $${i.results[1]!.result}.` }),
    ]);
    expect(a.unchecked).toEqual([]);
    expect(Number(seen[2]!.results[1]!.result), seen[2]!.results[1]!.result).toBeCloseTo(Number(quotes[0]!.total) + Number(quotes[1]!.total), 2);
    expect(seen[2]!.results[2]!.result).toContain('777 is in no result');
  });

  it('count when the model asks for the same thing again beside them', async () => {
    const same = { tool: 'find_quotes', args: { status: 'sent' } };
    const a = await ask(manager, 'How many?', [{ calls: [same] }, { calls: [same], answer: 'There are 3.' }]);
    expect(a).toMatchObject({ status: 'done', text: 'There are 3.' });
    await ask(manager, 'How many?', [{ calls: [same] }, { calls: [same] }, { answer: 'There are 3.' }]);
    expect(seen[2]!.results).toHaveLength(1);
    expect(seen[2]!.sent_back).toContain('already');
  });

  it('know which quote is on the screen', async () => {
    await ask(rep, 'What about this one?', [{ answer: 'Fine.' }], { page: `/rfq/${quotes[0]!.rfqId}` });
    expect(seen[0]!.looking_at).toBe(`quote ${quotes[0]!.number}`);
    await ask(rep, 'And this one?', [{ answer: 'I cannot see it.' }], { page: `/rfq/${quotes[1]!.rfqId}` });
    expect(seen[0]!.looking_at).toBeUndefined();
  });

  it('say so when the model does not answer, and the next question works', async () => {
    // Once is forgiven.
    const again = await ask(manager, 'Hello', [() => { throw new Error('Not the right shape'); }, { answer: 'Hello.' }]);
    expect(again).toMatchObject({ status: 'done', text: 'Hello.' });
    const broken = await ask(manager, 'Hello', []);
    expect(broken).toMatchObject({ status: 'failed', text: 'I could not finish this. Ask again.' });
    expect(await ask(manager, 'Hello', [{ answer: 'Hello.' }])).toMatchObject({ status: 'done' });
  });

  it('end after a few steps, even when the model never stops looking', async () => {
    const a = await ask(manager, 'Loop', Array.from({ length: 7 }, (_, i) => ({ calls: [{ tool: 'find_items', args: { text: `bolt ${i}` } }] })));
    expect(a.status).toBe('done');
    expect(seen).toHaveLength(7);
  });
});

describe('what can be looked up', () => {
  it('is the same for a rep as on the pages: their own quotes, and no money checks', async () => {
    const mine = await look(rep, 'find_quotes');
    expect(mine.quotes.map((q: any) => q.number).toSorted()).toEqual([quotes[0]!.number, quotes[2]!.number].toSorted());
    expect(mine.count).toBe(2);
    expect(await look(rep, 'quote_details', { number: quotes[1]!.number })).toEqual({ found: false });
    const item = (await inTenant((tx) => tx.quoteLine.findFirst({ where: { version: { quotation_id: quotes[1]!.id } } })) as any).sku_snapshot;
    expect((await look(rep, 'price_history', { item })).quoted.filter((x: any) => x.number === quotes[1]!.number)).toEqual([]);
    expect((await look(manager, 'price_history', { item })).quoted.map((x: any) => x.number)).toContain(quotes[1]!.number);
    expect(JSON.stringify(await look(rep, 'waiting'))).not.toContain(quotes[1]!.number);
    const mias = await inTenant((tx) => tx.quotation.findUnique({ where: { id: quotes[1]!.id } })) as any;
    const customer = await inTenant((tx) => tx.customer.findUnique({ where: { id: mias.customer_id } })) as any;
    expect((await look(rep, 'find_customers', { text: customer.name })).customers[0].quotes).toBe(0);
    for (const tool of ['money_findings', 'erp_records', 'sales_figures', 'results', 'propose_customer_rep', 'propose_quote_look']) {
      expect(await look(rep, tool)).toBe('There is no such tool.');
      expect(seen[0]!.tools.map((t) => t.name)).not.toContain(tool);
    }
    expect(seen[0]!.not_for_this_role).toEqual(['the reports', 'the invoices', 'the ERP’s invoices, bills and orders', 'the exception reports']);
  });

  it('adds up what was invoiced, less the credits', async () => {
    const sales = new Map<string, number>();
    for (const doc of h.documents) {
      if (doc.kind !== 'INVOICE' && doc.kind !== 'CREDIT_MEMO') continue;
      const sum = doc.lines.reduce((n, l) => n + l.amount, 0) * (doc.kind === 'INVOICE' ? 1 : -1);
      sales.set(doc.date.slice(0, 7), (sales.get(doc.date.slice(0, 7)) ?? 0) + sum);
    }
    const months = (await look(manager, 'sales_figures', { by: 'month' })).rows;
    expect(months.map((r: any) => r.name)).toEqual([...sales.keys()].toSorted());
    for (const r of months) expect(Number(r.sales)).toBeCloseTo(sales.get(r.name)!, 1);
    const customers = (await look(manager, 'sales_figures', { by: 'customer' })).rows;
    expect(customers[0].name).toEqual(expect.any(String));
    expect(Number(customers[0].sales)).toBeGreaterThanOrEqual(Number(customers[1].sales));
  });

  it('counts records and findings the way the Money page does', async () => {
    const bills = await look(manager, 'erp_records', { kind: 'BILL' });
    expect(bills.count).toBe(h.documents.filter((x) => x.kind === 'BILL').length);
    expect(bills.records[0].lines.length).toBeGreaterThan(0);
    const overdue = await look(manager, 'erp_records', { kind: 'INVOICE', only: 'overdue' });
    expect(overdue.records.every((r: any) => r.open !== null && (r.due ?? '') < TODAY)).toBe(true);
    const page = (await manager('get', '/v1/money').expect(200)).body.checks;
    const told = await look(manager, 'money_findings');
    expect(told.map((c: any) => [c.kind, c.count])).toEqual(page.map((c: any) => [c.kind, c.open.count]));
    const kind = told.find((c: any) => c.count > 0).kind;
    expect((await look(manager, 'money_findings', { kind })).findings[0]).toMatchObject({ id: expect.any(String), title: expect.any(String) });
  });

  it('includes items, customers, results and what waits', async () => {
    const item = d.items.find((i) => i.active)!;
    const found = (await look(rep, 'find_items', { text: item.sku })).items[0];
    expect(found).toMatchObject({ item: item.sku });
    expect(Number(found.list_price)).toBeCloseTo(Number(item.listPrice), 4);
    expect((await look(manager, 'results')).quotes_made).toBe(3);
    expect(await look(manager, 'waiting')).toMatchObject({ requests_to_check: { count: 0 }, quotes_waiting_for_a_managers_approval: [] });
    expect((await look(manager, 'find_quotes', { text: quotes[2]!.number, status: 'open', sort: 'largest' })).count).toBe(1);
    expect((await look(manager, 'find_quotes', { status: 'won' })).count).toBe(0);
  });

  it('does not call a line free that nobody has settled', async () => {
    const q = quotes[0]!;
    const line = (await inTenant(async (tx) => {
      const v = await tx.quoteVersion.findFirst({ where: { quotation_id: q.id }, orderBy: { version: 'desc' } });
      return tx.quoteLine.create({ data: { tenant_id: TENANT, version_id: v.id, line_no: 99, raw_buyer_text: '10 bolts', qty: 10, uom: 'EA', base_qty: 10, unit_price: 0, extended_price: 0, price_source: 'MANUAL' } });
    })) as any;
    const seenLine = (await look(rep, 'quote_details', { number: q.number })).lines.at(-1);
    expect(seenLine).toMatchObject({ asked: '10 bolts', state: 'No item chosen yet, so no price' });
    expect(seenLine).not.toHaveProperty('unit_price');
    expect(seenLine).not.toHaveProperty('line_total');
    const found = (await look(rep, 'find_quotes', { text: q.number })).quotes[0];
    expect(found).toMatchObject({ number: q.number, lines_without_a_price: 1 });
    await inTenant((tx) => tx.quoteLine.delete({ where: { id: line.id } }));
  });

  it('says how far back the records go, and keeps other currencies out of the sum', async () => {
    const whole = await look(manager, 'erp_records', { kind: 'BILL' });
    expect(whole).toMatchObject({ records_start: expect.any(String), in_other_currencies: 0 });
    expect(whole.incomplete).toBeUndefined();
    const [bill] = (await inTenant((tx) => tx.erpDocument.findMany({ where: { kind: 'BILL' }, take: 1 }))) as any[];
    await inTenant((tx) => tx.erpDocument.update({ where: { id: bill.id }, data: { foreign_currency: 'EUR' } }));
    const less = await look(manager, 'erp_records', { kind: 'BILL' });
    expect(less).toMatchObject({ count: whole.count, in_other_currencies: 1 });
    expect(Number(whole.total_of_all) - Number(less.total_of_all)).toBeCloseTo(Number(bill.total), 2);
    await inTenant((tx) => tx.erpDocument.update({ where: { id: bill.id }, data: { foreign_currency: null } }));

    // As it is while the first reading goes on: only the newest months are there.
    const cursor = (await inTenant((tx) => tx.syncCursor.findFirst({ where: { entity: 'documents' } }))) as any;
    const state = JSON.parse(cursor.cursor);
    for (const k of Object.keys(state)) state[k].months = Object.fromEntries(Object.entries(state[k].months).filter(([m]) => m === TODAY.slice(0, 7)));
    await inTenant((tx) => tx.syncCursor.update({ where: { id: cursor.id }, data: { cursor: JSON.stringify(state) } }));
    expect((await look(manager, 'sales_figures', { by: 'total' })).incomplete).toContain('still being read');
    expect((await look(manager, 'sales_figures', { by: 'total', from: `${TODAY.slice(0, 7)}-01` })).incomplete).toBeUndefined();
    await inTenant((tx) => tx.syncCursor.update({ where: { id: cursor.id }, data: { cursor: cursor.cursor } }));
  });

  it('shows a purchase order to the rep whose quote it answers, and to nobody else', async () => {
    // The emails with the orders belong to nobody. The quotes they answer do.
    const email = quotes[2]!.rfqId;
    await inTenant((tx) => tx.rfq.update({ where: { id: email }, data: { owner_user_id: null } }));
    const made = await inTenant(async (tx) => {
      const out = [];
      for (const [q, po] of [[quotes[0]!, 'PO-MINE'], [quotes[1]!, 'PO-THEIRS']] as const) {
        out.push(await tx.inboundOrder.create({ data: { tenant_id: TENANT, rfq_id: email, quote_id: q.id, buyer_po_number: po, status: 'pending_review' } }));
      }
      return out;
    }) as any[];
    const orders = JSON.stringify((await look(rep, 'waiting')).purchase_orders_to_check);
    expect(orders).toContain('PO-MINE');
    expect(orders).not.toContain('PO-THEIRS');
    await inTenant(async (tx) => {
      await tx.inboundOrder.deleteMany({ where: { id: { in: made.map((o) => o.id) } } });
      await tx.rfq.update({ where: { id: email }, data: { owner_user_id: repId } });
    });
  });

  it('includes documents the company gives it', async () => {
    const { body } = await manager('post', '/v1/assistant/documents', { title: 'Freight', content: 'Ground freight is free on orders over $1,500.\n\nReturns need a number from us first.' }).expect(201);
    await rep('post', '/v1/assistant/documents', { title: 'Mine', content: 'x' }).expect(403);
    expect((await look(rep, 'search_documents', { text: 'free freight' })).passages[0]).toMatchObject({ title: 'Freight', content: expect.stringContaining('$1,500') });
    await manager('delete', `/v1/assistant/documents/${body.id}`).expect(200);
    expect((await look(rep, 'search_documents', { text: 'free freight' })).passages).toEqual([]);
  });
});

describe('changes', () => {
  it('happen only once they are confirmed, once, and by the person who asked', async () => {
    const q = quotes[0]!;
    const a = await propose(rep, 'propose_outcome', { quote: q.number, outcome: 'won', reason: 'Best delivery' });
    expect(a.cards).toEqual([{ id: expect.any(String), status: 'waiting', preview: expect.objectContaining({ title: `Note ${q.number} as won`, changes: [{ what: 'Outcome', from: 'Open', to: 'Won' }, { what: 'Reason', from: 'None', to: 'Best delivery' }] }) }]);
    expect(((await quote(q.id)) as any).outcome).toBeNull();
    const { id } = a.cards[0];
    await settle(manager, id, 'done').expect(404);
    expect((await Promise.all([settle(rep, id, 'done'), settle(rep, id, 'done')])).map((r) => r.status).toSorted()).toEqual([200, 409]);
    expect(await quote(q.id)).toMatchObject({ outcome: 'won', outcome_reason: 'Best delivery' });
    await settle(rep, id, 'undone').expect(200);
    expect(await quote(q.id)).toMatchObject({ outcome: null, outcome_reason: null });
    await settle(rep, id, 'undone').expect(409);
    const log = await inTenant((tx) => tx.auditEvent.findMany({ where: { action: { startsWith: 'assistant.' }, entity_id: id } })) as any[];
    expect(log.map((l) => l.action).toSorted()).toEqual(['assistant.confirmed', 'assistant.undone']);
  });

  it('are dropped when the person says no', async () => {
    const a = await propose(rep, 'propose_outcome', { quote: quotes[0]!.number, outcome: 'lost' });
    await settle(rep, a.cards[0].id, 'dismissed').expect(200);
    await settle(rep, a.cards[0].id, 'done').expect(409);
    expect(((await quote(quotes[0]!.id)) as any).outcome).toBeNull();
  });

  it('do not run when the card is not true any more', async () => {
    const q = quotes[2]!;
    const a = await propose(rep, 'propose_outcome', { quote: q.number, outcome: 'won' });
    await inTenant((tx) => tx.quotation.update({ where: { id: q.id }, data: { outcome: 'lost' } }));
    const res = await settle(rep, a.cards[0].id, 'done').expect(409);
    expect(res.body.error.message).toContain('changed in the meantime');
    expect(((await quote(q.id)) as any).outcome).toBe('lost');
    await inTenant((tx) => tx.quotation.update({ where: { id: q.id }, data: { outcome: null } }));
  });

  it('cannot reach a colleague’s quote, and do not say that it exists', async () => {
    for (const number of [quotes[1]!.number, 'Q-NONE']) {
      const a = await propose(rep, 'propose_outcome', { quote: number, outcome: 'won' });
      expect(a.cards).toEqual([]);
      expect(seen[1]!.results[0]!.result).toBe('No card: There is no quote with that number.');
    }
  });

  it('plan a reminder and take it back', async () => {
    const day = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
    const a = await propose(rep, 'propose_reminder', { quote: quotes[0]!.number, day });
    const planned = () => inTenant((tx) => tx.followup.findMany({ where: { quotation_id: quotes[0]!.id, status: 'scheduled' } })) as Promise<any[]>;
    const before = (await planned()).length;
    await settle(rep, a.cards[0].id, 'done').expect(200);
    expect((await planned()).map((f) => f.due_at.toISOString().slice(0, 10))).toContain(day);
    await settle(rep, a.cards[0].id, 'undone').expect(200);
    expect(await planned()).toHaveLength(before);
    await propose(rep, 'propose_reminder', { quote: quotes[0]!.number, day: '2020-01-01' });
    expect(seen[1]!.results[0]!.result).toContain('No card');
  });

  it('give a quote and a customer to someone', async () => {
    const a = await propose(manager, 'propose_quote_owner', { quote: quotes[1]!.number, person: 'Rob' });
    expect(a.cards[0].preview.changes).toEqual([{ what: 'Belongs to', from: 'Mia Manager', to: 'Rob Rep' }]);
    await settle(manager, a.cards[0].id, 'done').expect(200);
    expect(await quote(quotes[1]!.id)).toMatchObject({ owner_user_id: repId });
    expect(await inTenant((tx) => tx.rfq.findUnique({ where: { id: quotes[1]!.rfqId } }))).toMatchObject({ owner_user_id: repId });
    await settle(manager, a.cards[0].id, 'undone').expect(200);
    expect(await quote(quotes[1]!.id)).toMatchObject({ owner_user_id: managerId });

    const customer = await inTenant((tx) => tx.customer.findFirst({ where: { is_active: true } })) as any;
    const c = await propose(manager, 'propose_customer_rep', { customer: customer.name, person: 'Rob Rep' });
    await settle(manager, c.cards[0].id, 'done').expect(200);
    const rep1 = async () => ((await inTenant((tx) => tx.customer.findUnique({ where: { id: customer.id } }))) as any).owner_user_id;
    expect(await rep1()).toBe(repId);
    await settle(manager, c.cards[0].id, 'undone').expect(200);
    expect(await rep1()).toBeNull();
    await propose(manager, 'propose_customer_rep', { customer: customer.name, person: 'Zoe' });
    expect(seen[1]!.results[0]!.result).toContain('Nobody here has that name');
  });

  it('change how quotes look, and only what was asked', async () => {
    const settings = () => inTenant((tx) => tx.tenantSettings.findFirst()) as Promise<any>;
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { branding: { companyName: 'Acme', footerNote: 'Thanks' } } }));
    const a = await propose(manager, 'propose_quote_look', { valid_days: '45', footer: 'Prices hold for 45 days', main_color: '#0a5c36' });
    expect(a.cards[0].preview.changes.map((c: any) => [c.what, c.from])).toEqual([['Prices are valid for', '30 days'], ['Line at the foot', 'Thanks'], ['Main color', 'As it comes']]);
    await settle(manager, a.cards[0].id, 'done').expect(200);
    expect(await settings()).toMatchObject({ quote_validity_days: 45, branding: { companyName: 'Acme', footerNote: 'Prices hold for 45 days', primaryColor: '#0a5c36' } });
    await settle(manager, a.cards[0].id, 'undone').expect(200);
    expect(await settings()).toMatchObject({ quote_validity_days: 30, branding: { companyName: 'Acme', footerNote: 'Thanks', primaryColor: null } });
    await propose(manager, 'propose_quote_look', { main_color: 'red; background: url(x)' });
    expect(seen[1]!.results[0]!.result).toContain('No card');
  });

  it('are not taken back on a quote that went to a colleague, or over what somebody else did since', async () => {
    const q = quotes[0]!;
    const done = async (as: Api, tool: string, args: Record<string, string>) => {
      const { id } = (await propose(as, tool, args)).cards[0];
      await settle(as, id, 'done').expect(200);
      return id as string;
    };
    const lost = await done(rep, 'propose_outcome', { quote: q.number, outcome: 'lost', reason: 'Price' });
    await asColleagues(q, () => settle(rep, lost, 'undone').expect(404));
    await inTenant((tx) => tx.quotation.update({ where: { id: q.id }, data: { outcome_reason: 'Too late' } }));
    await settle(rep, lost, 'undone').expect(409);
    expect(await quote(q.id)).toMatchObject({ outcome: 'lost', outcome_reason: 'Too late' });
    // The reason that would go is on the card, also when none is given for the new outcome.
    const won = (await propose(rep, 'propose_outcome', { quote: q.number, outcome: 'won' })).cards[0];
    expect(won.preview.changes).toContainEqual({ what: 'Reason', from: 'Too late', to: 'None' });
    await inTenant((tx) => tx.quotation.update({ where: { id: q.id }, data: { outcome: null, outcome_reason: null, status: 'awaiting_approval' } }));
    expect((await propose(rep, 'propose_outcome', { quote: q.number, outcome: 'won' })).cards).toEqual([]);
    await inTenant((tx) => tx.quotation.update({ where: { id: q.id }, data: { status: 'sent' } }));

    const day = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const reminder = await done(rep, 'propose_reminder', { quote: q.number, day });
    await asColleagues(q, () => settle(rep, reminder, 'undone').expect(404));
    await settle(rep, reminder, 'undone').expect(200);

    const terms = await done(manager, 'propose_quote_look', { terms: 'Net 30' });
    const own = await inTenant((tx) => tx.tenantSettings.findFirst());
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { branding: { ...(own as any).branding, termsText: 'Net 10' } } }));
    await settle(manager, terms, 'undone').expect(409);
    expect(((await inTenant((tx) => tx.tenantSettings.findFirst())) as any).branding.termsText).toBe('Net 10');

    const [f] = (await look(manager, 'money_findings', { kind: 'BILL_TWICE' })).findings;
    const marked = await done(manager, 'propose_finding_settled', { id: f.id, as: 'done' });
    await s.api('post', `/v1/money/findings/${f.id}`, { status: 'dismissed', note: 'Agreed with them' }).expect(200);
    await settle(manager, marked, 'undone').expect(409);
    expect(await inTenant((tx) => tx.moneyFinding.findUnique({ where: { id: f.id } }))).toMatchObject({ status: 'dismissed', note: 'Agreed with them' });
    await s.api('post', `/v1/money/findings/${f.id}`, { status: 'open' }).expect(200);
  });

  it('settle a finding of the exception reports', async () => {
    const f = (await manager('get', '/v1/money/findings').expect(200)).body.items[0];
    const a = await propose(manager, 'propose_finding_settled', { id: f.id, as: 'not_a_problem', note: 'Agreed by phone' });
    const now = () => inTenant((tx) => tx.moneyFinding.findUnique({ where: { id: f.id } })) as Promise<any>;
    expect((await now()).status).toBe('open');
    await settle(manager, a.cards[0].id, 'done').expect(200);
    expect(await now()).toMatchObject({ status: 'dismissed', note: 'Agreed by phone', settled_by: managerId });
    await settle(manager, a.cards[0].id, 'undone').expect(200);
    expect(await now()).toMatchObject({ status: 'open', note: null });
  });
});

describe('around it', () => {
  it('keeps a conversation to the person who had it, until they delete it', async () => {
    const a = await ask(manager, 'Hello', [{ answer: 'Hello.' }]);
    const url = `/v1/assistant/conversations/${a.conversationId}`;
    await rep('get', url).expect(404);
    await rep('delete', url).expect(404);
    await rep('post', '/v1/assistant/questions', { question: 'Hi', conversationId: a.conversationId }).expect(404);
    expect((await rep('get', '/v1/assistant/conversations').expect(200)).body.items.map((c: any) => c.id)).not.toContain(a.conversationId);
    await manager('delete', url).expect(200);
    await manager('get', url).expect(404);
  });

  it('answers one question at a time: a new one, or Stop, ends the one before', async () => {
    const llm = s.get(LlmService) as unknown as { primary: { invoke(p: any): Promise<unknown> } };
    const invoke = llm.primary.invoke;
    let go = () => {};
    const wait = new Promise<void>((r) => (go = r));
    llm.primary.invoke = async (p) => {
      await wait;
      return { rawText: JSON.stringify({ calls: [], answer: 'Too late.', next: [] }), inputTokens: 1, outputTokens: 1, costUsd: '0' };
    };
    const one = (await manager('post', '/v1/assistant/questions', { question: 'One' }).expect(201)).body;
    const two = (await manager('post', '/v1/assistant/questions', { question: 'Two' }).expect(201)).body;
    const at = async (q: any) => (await manager('get', `/v1/assistant/conversations/${q.conversationId}`).expect(200)).body.messages.at(-1);
    expect(await at(one)).toMatchObject({ status: 'failed', text: 'Stopped.' });
    expect((await at(two)).status).toBe('working');
    await rep('post', '/v1/assistant/stop').expect(200);
    expect((await at(two)).status).toBe('working');
    await manager('post', '/v1/assistant/stop').expect(200);
    go();
    await new Promise((r) => setTimeout(r, 500));
    llm.primary.invoke = invoke;
    // The answers that came after all are thrown away.
    for (const q of [one, two]) expect(await at(q)).toMatchObject({ status: 'failed', text: 'Stopped.' });
  });

  it('takes only a few questions of one person at once, and keeps no answer outside the conversation', async () => {
    const llm = s.get(LlmService) as unknown as { primary: { invoke(p: any): Promise<unknown> } };
    const invoke = llm.primary.invoke;
    let [go, calls] = [() => {}, 0];
    const wait = new Promise<void>((r) => (go = r));
    llm.primary.invoke = async () => {
      calls++;
      await wait;
      return { rawText: JSON.stringify({ calls: [], answer: 'Yes.', next: [] }), inputTokens: 1, outputTokens: 1, costUsd: '0' };
    };
    const got = await Promise.all(Array.from({ length: 12 }, () => manager('post', '/v1/assistant/questions', { question: 'Hello?' })));
    expect(got.filter((r) => r.status === 201)).toHaveLength(3);
    expect(got.filter((r) => r.status === 429)).toHaveLength(9);
    expect(await inTenant((tx) => tx.copilotMessage.count({ where: { status: 'working' } }))).toBe(1);
    go();
    await new Promise((r) => setTimeout(r, 500));
    llm.primary.invoke = invoke;
    expect(calls).toBeLessThanOrEqual(3);
    expect((await ask(manager, 'Hello?', [{ answer: 'Hello.' }])).status).toBe('done');
    expect(await inTenant((tx) => tx.llmCall.count({ where: { task: 'assistant', response_key: { not: null } } }))).toBe(0);
  });

  it('has a daily limit of its own, which leaves the reading of emails alone', async () => {
    const llm = s.get(LlmService) as unknown as { cfg: { ASSISTANT_DAILY_CALL_LIMIT: number }; refuseOverLimit(t: string, task: string): Promise<void> };
    const { cfg } = llm;
    const before = cfg.ASSISTANT_DAILY_CALL_LIMIT;
    cfg.ASSISTANT_DAILY_CALL_LIMIT = 1;
    try {
      expect(await ask(manager, 'Hello', [{ answer: 'Hello.' }])).toMatchObject({ status: 'failed', text: expect.stringContaining('tomorrow') });
      await expect(llm.refuseOverLimit(TENANT, 'extract_lines')).resolves.toBeUndefined();
    } finally {
      cfg.ASSISTANT_DAILY_CALL_LIMIT = before;
    }
  });
});
