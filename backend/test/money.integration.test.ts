import fs from 'node:fs';
import { type Distributor, dummyDistributor, type TradingHistory, tradingHistory } from '@cd/eval';
import { limitsOf } from '@cd/contracts';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../src/modules/auth/auth.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { type Stack, startStack, TENANT } from './harness.js';
import { PretendQuickBooks } from './quickbooks-server.js';

/**
 * Two years of made-up buying and selling with mistakes planted in it, read out of the ERP the way a customer's would
 * be. Every planted mistake has to be found, and nothing else: what merely looks like one is in there as well.
 *
 * QuickBooks is the stand-in. For real Odoo servers set ODOO_TRADE to a list such as
 * http://127.0.0.1:18069/trade18=/path/made.json, where the file says which record each document became, as
 * OdooServer.trade gives it back.
 */
/** The app reads by itself as well, by the real clock. So the stand-in's history ends today. The Odoo servers were filled on this day. */
const ODOO_FILLED = '2026-12-26';
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

interface Books {
  name: string;
  d: Distributor;
  h: TradingHistory;
  now: Date;
  provider: string;
  credentials: object;
  setUp?(): void;
  tearDown?(): void;
  /** What the ERP's id of a document stands for in the history. */
  document(id: string): string;
}

function quickbooks(): Books & { server: PretendQuickBooks } {
  const d = dummyDistributor({ items: 600, customers: 60, requests: 0 });
  const now = new Date();
  const h = tradingHistory(d, { today: dayOf(now) });
  const server = new PretendQuickBooks(d);
  server.trade(d, h);
  return {
    name: 'QuickBooks', d, h, now, server, provider: 'QBD_CONDUCTOR', credentials: { conductorApiKey: 'sk_made_up', endUserId: 'end_usr_made_up' },
    setUp: () => server.install(), tearDown: () => server.uninstall(), document: (id) => id,
  };
}

function odoo(at: string): Books {
  const [address, file] = at.split('=') as [string, string];
  const url = new URL(address);
  const d = dummyDistributor({ items: 600, customers: 40, requests: 0 });
  const back = new Map((JSON.parse(fs.readFileSync(file, 'utf8')) as Array<[string, number]>).map(([id, n]) => [`${id.split('-')[0]}:${n}`, id]));
  return {
    name: `Odoo at ${address}`, d, h: tradingHistory(d, { today: ODOO_FILLED, days: 420, everyDays: 45 }), now: new Date(`${ODOO_FILLED}T12:00:00Z`), provider: 'ODOO',
    credentials: { url: url.origin, database: url.pathname.slice(1), login: 'counterdesk', apiKey: 'made-up-key' },
    document: (id) => {
      const n = id.split(':').at(-1);
      return ['PURCHASE_ORDER', 'SALES_ORDER', 'INVOICE', 'BILL', 'CREDIT_MEMO', 'VENDOR_CREDIT'].map((k) => `${k}:${n}`).map((k) => back.get(k) ?? '').filter(Boolean).join('|');
    },
  };
}

const all = [quickbooks(), ...(process.env.ODOO_TRADE ?? '').split(',').filter(Boolean).map(odoo)];

describe.each(all)('exceptions in $name', (books) => {
  let stack: Stack;
  const { now } = books;
  const services = async () => {
    const [{ ErpDocumentsService }, { MoneyService }, { ErpService }, { TenancyService }] = await Promise.all([
      import('../src/modules/erp/erp-documents.service.js'), import('../src/modules/money/money.service.js'), import('../src/modules/erp/erp.service.js'), import('../src/modules/tenancy/tenancy.service.js'),
    ]);
    return { documents: stack.get(ErpDocumentsService), money: stack.get(MoneyService), erp: stack.get(ErpService), tenancy: stack.get(TenancyService) };
  };
  const findings = async (status = 'open') => {
    const { tenancy } = await services();
    return tenancy.withTenant(TENANT, (tx) => tx.moneyFinding.findMany({ where: { status } }));
  };

  const as = async (role: string, name = role) => {
    const { tenancy } = await services();
    const [id, email] = [crypto.randomUUID(), `${name.toLowerCase()}-money@acme.test`];
    await tenancy.withTenant(TENANT, (tx) => tx.user.create({ data: { id, tenant_id: TENANT, name, email, role } }));
    await stack.get(PlatformService).createIdentity(id, TENANT, email, await stack.get(AuthService).hashPassword('A-long-password-1'));
    const res = await request(stack.app.getHttpServer()).post('/v1/auth/login').send({ email, password: 'A-long-password-1' }).expect(200);
    const call = (method: 'get' | 'post', url: string, body?: object) =>
      request(stack.app.getHttpServer())[method](url).set('Cookie', res.headers['set-cookie'] as unknown as string[]).set('X-CSRF-Token', res.body.csrfToken).send(body);
    return Object.assign(call, { id });
  };

  beforeAll(async () => {
    books.setUp?.();
    stack = await startStack({ ERP_ALLOW_PRIVATE_HOSTS: 'true' });
    await stack.api('post', `/v1/erp/connect/${books.provider}`, { credentials: books.credentials }).expect(201);
    const { erp, tenancy } = await services();
    // The app reads by itself after connecting. This waits for it.
    for (let i = 0; i < 240; i++) {
      const done = await tenancy.withTenant(TENANT, (tx) => tx.syncRun.findMany({ where: { status: 'success', entity: { in: ['catalog', 'customers'] } } }));
      if (done.length >= 2) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(erp).toBeDefined();
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    books.tearDown?.();
  });

  it('reads none of it until an admin turns it on', async () => {
    const { documents } = await services();
    expect(await documents.refresh(TENANT, { now })).toBe(false);
    const { body } = await stack.api('get', '/v1/money').expect(200);
    expect(body.coverage).toMatchObject({ on: false, provider: books.provider });
    expect(body.coverage.kinds.every((k: any) => k.count === 0)).toBe(true);
  });

  it('then starts, also when several ask for it in the same moment', async () => {
    const { documents, tenancy } = await services();
    await stack.api('post', '/v1/money/records', { on: true }).expect(200);
    await tenancy.withTenant(TENANT, (tx) => tx.syncCursor.deleteMany({ where: { entity: 'documents' } }));
    await Promise.all(Array.from({ length: 6 }, () => documents.refresh(TENANT, { now, budgetMs: 0 })));
    expect(await tenancy.withTenant(TENANT, (tx) => tx.syncCursor.count({ where: { entity: 'documents' } }))).toBe(1);
  });

  it('then copies every document, line by line', async () => {
    const { documents, tenancy } = await services();
    const from = Date.now();
    for (let i = 0; i < 60; i++) {
      await documents.refresh(TENANT, { now });
      if ((await documents.coverage(TENANT, now)).kinds.every((k) => k.isComplete)) break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    const coverage = await documents.coverage(TENANT, now);
    console.log(JSON.stringify({ seconds: Math.round((Date.now() - from) / 1000), kinds: coverage.kinds.map((k) => `${k.kind} ${k.count} ${k.unavailable ?? ''}`) }));
    expect(coverage.kinds.filter((k) => !k.isComplete || k.unavailable)).toEqual([]);

    const kept = await tenancy.withTenant(TENANT, (tx) => tx.erpDocument.findMany({ include: { lines: true } }));
    const seen = new Map(kept.map((k) => [books.document(k.erp_document_id).split('|').find((x) => x.startsWith(`${k.kind}-`)), k]));
    const wrong: unknown[] = [];
    for (const doc of books.h.documents) {
      const k = seen.get(doc.id);
      const total = doc.lines.reduce((sum, l) => sum + l.amount, 0);
      const isClosedShort = doc.kind === 'PURCHASE_ORDER' && doc.closed && doc.lines.some((l) => (l.received ?? 0) < l.qty);
      // Odoo adds sales tax to its orders by itself, and the total holds it. What a line comes to is without tax.
      const isTotalRight = k && (isClosedShort || Math.abs(Number(k.total) - total) <= 0.011 || (books.provider === 'ODOO' && doc.kind.endsWith('_ORDER') && Number(k.total) > total));
      if (!k || k.doc_date.toISOString().slice(0, 10) !== doc.date || k.lines.length !== doc.lines.length || !isTotalRight) {
        wrong.push([doc.id, doc.date, total, k?.doc_date, k?.total.toString(), k?.lines.length, doc.lines.length]);
        continue;
      }
      for (const [i, l] of doc.lines.entries()) {
        const kl = k.lines.toSorted((a, b) => a.line_no - b.line_no)[i]!;
        const holds = l.inPacks ? books.d.items.find((x) => x.sku === l.sku)!.pack!.holds : 1;
        if (!isClosedShort && (Number(kl.qty) !== l.qty || Number(kl.unit_size) !== holds || Math.abs(Number(kl.amount) - l.amount) > 0.006)) wrong.push([doc.id, l, kl]);
      }
    }
    console.log(JSON.stringify({ documents: books.h.documents.length, wrong: wrong.length, first: wrong.slice(0, 5) }));
    expect(wrong).toEqual([]);
  }, 240_000);

  it('checks the connection: what it holds, month by month, to compare with the ERP’s own reports', async () => {
    const { tenancy, erp } = await services();
    const asked = 'server' in books ? (books.server as PretendQuickBooks).log.length : 0;
    expect((await stack.api('get', '/v1/erp/check').expect(200)).body).toEqual({ report: null });
    const { report } = (await stack.api('post', '/v1/erp/check').expect(200)).body as { report: any };
    const row = (area: string, name: string) => report.rows.find((r: any) => r.area === area && r.name === name);

    expect(report.provider).toBe(books.provider);
    expect(row('Connection', 'Answers')).toMatchObject({ state: 'ok', value: expect.stringMatching(/seconds?$/) });
    expect(row('Connection', 'Live price and stock')).toMatchObject({ state: 'ok' });
    const kept = await tenancy.withTenant(TENANT, async (tx) => ({ items: await tx.catalogItem.count({ where: { is_active: true } }), customers: await tx.customer.count({ where: { is_active: true } }) }));
    expect(row('Items', 'Read').value).toBe(kept.items.toLocaleString('en-US'));
    expect(row('Customers', 'Read').value).toBe(kept.customers.toLocaleString('en-US'));
    // Nobody has chosen one yet, and without it such a quote cannot be written.
    expect(row('Quotes and orders', 'Item for freight')).toMatchObject({ state: 'look', value: 'Not chosen' });
    // In Odoo an order that was billed in part has a real invoice of its own, which the history only notes on the order.
    const billed = books.provider !== 'ODOO' ? [] : books.h.documents.filter((x) => x.kind === 'SALES_ORDER' && x.lines.some((l) => l.billed))
      .map((x) => ({ kind: 'INVOICE', date: x.date, lines: x.lines.map((l) => ({ amount: Math.round((l.billed ?? 0) * l.price * 100) / 100 })) }));
    const held = [...books.h.documents, ...billed];
    const count = (kind: string) => held.filter((x) => x.kind === kind).length.toLocaleString('en-US');
    expect(row('Records', 'Invoices')).toMatchObject({ state: 'ok', value: count('INVOICE') });
    expect(row('Records', 'Supplier bills')).toMatchObject({ state: 'ok', value: count('BILL') });

    // Twelve whole months and this one so far, newest first.
    expect(report.months).toHaveLength(13);
    expect(report.months[0].month).toBe(dayOf(new Date()).slice(0, 7));
    const unlike = report.months.flatMap((m: any) =>
      (['INVOICE', 'BILL'] as const).flatMap((kind) => {
        const docs = held.filter((x) => x.kind === kind && x.date.startsWith(m.month));
        const total = docs.reduce((sum, x) => sum + x.lines.reduce((s, l) => s + l.amount, 0), 0);
        const got = kind === 'INVOICE' ? m.invoices : m.bills;
        return got.count === docs.length && Math.abs(Number(got.total) - total) <= 0.01 * docs.length + 0.01 ? [] : [[m.month, kind, docs.length, total, got]];
      }),
    );
    expect(unlike).toEqual([]);

    // It can be shown to anybody who helps with the set-up: nobody's name is in it, and it changed nothing in the ERP.
    const names = await tenancy.withTenant(TENANT, (tx) => tx.customer.findMany({ select: { name: true } }));
    expect(names.filter((n) => JSON.stringify(report).includes(n.name))).toEqual([]);
    if ('server' in books) expect((books.server as PretendQuickBooks).log.slice(asked).filter((r) => r.method !== 'GET')).toEqual([]);

    expect((await stack.api('get', '/v1/erp/check').expect(200)).body.report).toEqual(report);
    const csv = (await stack.api('get', '/v1/erp/check.csv').expect(200)).text;
    expect(csv).toContain('Area,What,Value,Result,Note');
    expect(csv).toContain(`Invoices in ${report.months[1].month}`);
    await (await as('manager', 'checks'))('post', '/v1/erp/check').expect(403);

    // An ERP that is switched off is said, and the rest is still told.
    const health = erp.checkHealth;
    try {
      erp.checkHealth = async () => ({ provider: books.provider, ok: false, status: 'offline' as const, message: 'QuickBooks is closed', checkedAt: '' }) as never;
      const off = (await stack.api('post', '/v1/erp/check').expect(200)).body.report;
      expect(off.rows[0]).toMatchObject({ area: 'Connection', name: 'Answers', state: 'stop', hint: 'QuickBooks is closed' });
      expect(off.rows.find((r: any) => r.name === 'Live price and stock')).toBeUndefined();
      expect(off.months).toHaveLength(13);
    } finally {
      erp.checkHealth = health;
    }
  }, 60_000);

  it('writes amounts in the currency of the company', async () => {
    const { money, tenancy } = await services();
    await money.check(TENANT, now);
    const listed = async () => JSON.stringify((await stack.api('get', '/v1/money/findings?limit=200').expect(200)).body.items.map((f: any) => [f.proof.title, f.proof.detail]));
    expect(await listed()).toMatch(/\$\d/);
    const currency = (value: string) => tenancy.withTenant(TENANT, (tx) => tx.tenantSettings.updateMany({ data: { currency: value } }));
    await currency('GBP');
    const inPounds = await listed();
    await currency('USD');
    expect(inPounds).toMatch(/£\d/);
    expect(inPounds).not.toMatch(/\$\d/);
  }, 60_000);

  it('finds every planted mistake with the right amount, and nothing else', async () => {
    const { money, tenancy } = await services();
    const from = Date.now();
    await money.check(TENANT, now);
    const took = Date.now() - from;
    const rows = await findings();
    const { customers, items } = await tenancy.withTenant(TENANT, async (tx) => ({
      customers: await tx.customer.findMany({ select: { erp_customer_id: true, name: true } }),
      items: await tx.catalogItem.findMany({ select: { erp_item_id: true, sku: true } }),
    }));
    const number = new Map(customers.map((c) => [c.erp_customer_id, books.d.customers.find((x) => x.name === c.name)?.number]));
    const sku = new Map(items.map((i) => [i.erp_item_id, i.sku]));
    const about = (f: (typeof rows)[number]): string => {
      const [a, b] = f.fingerprint.split('/') as [string, string];
      if (f.kind === 'SOLD_BELOW_COST') return `${number.get(a)}/${sku.get(b)}`;
      if (f.kind === 'OVERDUE' || f.kind === 'CUSTOMER_QUIET') return number.get(a) ?? a;
      if (f.kind === 'COST_UP' || f.kind === 'DEAD_STOCK') return sku.get(a) ?? a;
      return books.document(a);
    };
    const reached = (await stack.api('get', '/v1/money').expect(200)).body.checks.filter((c: any) => !c.whyNot).map((c: any) => c.kind);
    const planted = books.h.planted.filter((p) => reached.includes(p.kind));
    const missed = planted.filter((p) => !rows.some((f) => f.kind === p.kind && about(f).split('|').includes(p.about)));
    const extra = rows.filter((f) => !planted.some((p) => f.kind === p.kind && about(f).split('|').includes(p.about)));
    const amounts = planted.flatMap((p) => {
      const f = rows.find((x) => x.kind === p.kind && about(x).split('|').includes(p.about));
      return f && p.amount !== undefined && Math.abs(Number(f.amount) - p.amount) > 0.02 ? [[p.kind, p.about, p.amount, f.amount.toString()]] : [];
    });
    const count = Object.fromEntries(reached.map((k: string) => [k, planted.filter((p) => p.kind === k).length]));
    console.log(JSON.stringify({ ms: took, planted: count, found: rows.length, missed, extra: extra.map((f) => [f.kind, about(f), f.amount.toString(), (f.proof as any).title]).slice(0, 12), amounts: amounts.slice(0, 8) }, null, 1));
    expect(missed).toEqual([]);
    expect(extra).toEqual([]);
    expect(amounts).toEqual([]);
    expect(reached).toHaveLength(books.provider === 'ODOO' ? 10 : 9);
  }, 120_000);

  // The rest changes the books, which only the stand-in allows between two runs.
  if (!('server' in books)) return;
  const { server } = books as ReturnType<typeof quickbooks>;
  const bill = (id: string) => (server.lists.bills as any[]).find((b) => b.id === id);
  const one = async (kind: string, about: string) =>
    (await stack.api('get', `/v1/money/findings?kind=${kind}&limit=200`).expect(200)).body.items.find((f: any) => JSON.stringify(f.proof).includes(about));

  it('takes a decision, keeps it, and lets it be taken back', async () => {
    const { money } = await services();
    const { items, total } = (await stack.api('get', '/v1/money/findings?kind=BILL_TWICE').expect(200)).body;
    expect(total).toBe(4);
    const [a, b] = items;
    await stack.api('post', `/v1/money/findings/${a.id}`, { status: 'dismissed', note: 'Two deliveries' }).expect(200);
    await stack.api('post', `/v1/money/findings/${b.id}`, { status: 'done' }).expect(200);
    await money.check(TENANT, now);
    const dismissed = (await stack.api('get', '/v1/money/findings?status=dismissed').expect(200)).body.items;
    expect(dismissed).toHaveLength(1);
    expect(dismissed[0]).toMatchObject({ id: a.id, note: 'Two deliveries', settledBy: expect.any(String) });
    expect((await stack.api('get', '/v1/money/findings?kind=BILL_TWICE').expect(200)).body.total).toBe(2);
    await stack.api('post', `/v1/money/findings/${a.id}`, { status: 'open' }).expect(200);
    expect((await stack.api('get', '/v1/money/findings?kind=BILL_TWICE').expect(200)).body.total).toBe(3);
  });

  it('gives one report as a spreadsheet, with every exception in it', async () => {
    const { body } = await stack.api('get', '/v1/money/findings?kind=DEAD_STOCK').expect(200);
    const { text, headers } = await stack.api('get', '/v1/money/findings.csv?kind=DEAD_STOCK').expect(200);
    expect(headers['content-disposition']).toContain('exceptions.csv');
    const lines = text.split('\n');
    expect(lines[0]).toBe('Report,Exception,Details,Date,Amount,Assigned to,Note,Reviewed by,Reviewed on');
    expect(lines).toHaveLength(body.total + 1);
    expect(text).toContain(Number(body.items[0].amount).toFixed(2));
    await stack.api('get', '/v1/money/findings.csv?kind=NOPE').expect(400);
  });

  it('tells managers once', async () => {
    const { tenancy } = await services();
    const told = await tenancy.withTenant(TENANT, (tx) => tx.notification.findMany({ where: { kind: 'money.found' } }));
    const people = await tenancy.withTenant(TENANT, (tx) => tx.user.findMany({ where: { id: { in: told.map((t) => t.user_id!) } }, select: { role: true } }));
    expect(told.length).toBeGreaterThan(0);
    // The checks ran three times by now.
    expect(new Set(told.map((t) => t.user_id)).size).toBe(told.length);
    expect(people.every((r) => r.role === 'manager' || r.role === 'admin')).toBe(true);
  });

  it('works with the limits a manager sets, from the moment they are saved', async () => {
    const { money, tenancy } = await services();
    const dead = async (more = '') => (await stack.api('get', `/v1/money/findings?kind=DEAD_STOCK&limit=200${more}`).expect(200)).body;
    const check = async (kind: string) => (await stack.api('get', '/v1/money').expect(200)).body.checks.find((c: any) => c.kind === kind);
    const standard = await dead();
    expect((await check('DEAD_STOCK')).limits).toEqual({ on: true, amount: 100, value: 12 });
    // Between two of them, so that some stay and some go.
    const at = Math.ceil(Number(standard.items[Math.floor(standard.items.length / 2)].amount));
    const big = standard.items.filter((f: any) => Number(f.amount) >= at).map((f: any) => f.id);
    expect(big.length).toBeGreaterThan(0);
    expect(big.length).toBeLessThan(standard.total);
    const save = (body: object) => stack.api('post', '/v1/money/limits', body);
    await save({ kind: 'DEAD_STOCK', on: true, amount: at, value: 12 }).expect(200);
    expect((await dead()).items.map((f: any) => f.id)).toEqual(big);
    expect((await check('DEAD_STOCK')).limits.amount).toBe(at);
    // Two at once: whichever ends last has read the limits that hold.
    await Promise.all([money.check(TENANT, now), save({ kind: 'DEAD_STOCK', on: true, amount: at + 1_000_000, value: 12 }).expect(200)]);
    expect((await dead()).total).toBe(0);

    await save({ kind: 'DEAD_STOCK', on: false, amount: 100, value: 12 }).expect(200);
    await money.check(TENANT, now);
    expect(await check('DEAD_STOCK')).toMatchObject({ limits: { on: false }, open: { count: 0 } });
    expect((await check('BILL_TWICE')).open.count).toBeGreaterThan(0);

    await save({ kind: 'DEAD_STOCK', on: true, amount: 100, value: 12 }).expect(200);
    expect((await dead()).items.map((f: any) => f.id)).toEqual(standard.items.map((f: any) => f.id));

    const due = (await stack.api('get', '/v1/money/findings?kind=OVERDUE&limit=200').expect(200)).body.items;
    const late = Math.max(...due.flatMap((f: any) => f.proof.rows.map((r: any) => r[3])));
    await save({ kind: 'OVERDUE', on: true, amount: 1, value: late - 1 }).expect(200);
    const left = (await stack.api('get', '/v1/money/findings?kind=OVERDUE&limit=200').expect(200)).body.items;
    expect(left.length).toBeGreaterThan(0);
    expect(left.flatMap((f: any) => f.proof.rows.map((r: any) => r[3])).every((d: number) => d === late)).toBe(true);
    await save({ kind: 'OVERDUE', on: true, amount: 1, value: 0 }).expect(200);

    // Standard limits are not kept, so that a better standard reaches everyone who never chose.
    const kept = await tenancy.withTenant(TENANT, async (tx) => ({
      limits: (await tx.tenantSettings.findFirst())!.exception_limits,
      log: await tx.auditEvent.count({ where: { action: 'money.limits' } }),
    }));
    expect(kept).toEqual({ limits: {}, log: 6 });
    const refused = await save({ kind: 'DEAD_STOCK', on: true, amount: 100, value: 99 }).expect(400);
    expect(JSON.stringify(refused.body)).toContain('Months without sales has to be a whole number from 3 to 24.');
    await save({ kind: 'NOPE', on: true, amount: 1, value: null }).expect(400);
  }, 60_000);

  it('lets a manager assign exceptions, and shows a rep only the ones that are theirs', async () => {
    const { tenancy } = await services();
    const [rep, manager, looker] = [await as('rep', 'Robin'), await as('manager', 'Marlo'), await as('readonly', 'Lee')];
    const seen = async (who: typeof rep) => (await who('get', '/v1/money/findings?limit=200').expect(200)).body;
    const { items } = (await manager('get', '/v1/money/findings?kind=OVERDUE&limit=200').expect(200)).body;
    const [mine, other] = items;

    // Nothing of the company's records before there is a reason to.
    expect((await rep('get', '/v1/money').expect(200)).body).toMatchObject({ coverage: { on: true, provider: null, kinds: [] } });
    expect(await seen(rep)).toEqual({ items: [], total: 0 });
    await looker('get', '/v1/money').expect(403);

    await rep('post', '/v1/money/assign', { id: mine.id, to: rep.id }).expect(403);
    await rep('post', '/v1/money/limits', { kind: 'OVERDUE', on: false, amount: 1, value: 0 }).expect(403);
    await manager('post', '/v1/money/assign', { id: mine.id, to: looker.id }).expect(400);
    await manager('post', '/v1/money/assign', { id: mine.id, to: rep.id }).expect(200);
    expect((await manager('get', '/v1/money/findings?kind=OVERDUE').expect(200)).body.items[0].assignedTo).toEqual({ id: rep.id, name: 'Robin' });
    const told = await tenancy.withTenant(TENANT, (tx) => tx.notification.findMany({ where: { kind: 'money.assigned' } }));
    expect(told).toMatchObject([{ user_id: rep.id, payload: { by: 'Marlo', count: 1, about: mine.proof.title } }]);

    expect((await seen(rep)).items.map((f: any) => f.id)).toEqual([mine.id]);
    const overview = (await rep('get', '/v1/money').expect(200)).body;
    expect(overview.checks.filter((c: any) => c.open.count > 0)).toMatchObject([{ kind: 'OVERDUE', open: { count: 1 }, mine: { count: 1 } }]);
    const csv = (await rep('get', '/v1/money/findings.csv?kind=OVERDUE').expect(200)).text.split('\n');
    expect(csv).toHaveLength(2);
    expect(csv[1]).toContain('Robin');
    await rep('post', `/v1/money/findings/${other.id}`, { status: 'done' }).expect(404);
    await rep('post', `/v1/money/findings/${mine.id}`, { status: 'done', note: 'Paid today' }).expect(200);
    expect((await manager('get', '/v1/money/findings?kind=OVERDUE&status=done').expect(200)).body.items[0]).toMatchObject({ id: mine.id, note: 'Paid today', settledBy: 'Robin' });
    await manager('post', `/v1/money/findings/${mine.id}`, { status: 'open' }).expect(200);

    // A whole report at once, with one notice for all of it.
    await manager('post', '/v1/money/assign', { kind: 'BILL_TWICE', to: rep.id }).expect(200);
    const twice = (await manager('get', '/v1/money/findings?kind=BILL_TWICE').expect(200)).body;
    expect(twice.items.every((f: any) => f.assignedTo.id === rep.id)).toBe(true);
    expect((await manager('get', '/v1/money/findings?mine=true').expect(200)).body.total).toBe(0);
    expect(await tenancy.withTenant(TENANT, (tx) => tx.notification.count({ where: { kind: 'money.assigned' } }))).toBe(2);
    // Taking one back says nothing to anybody.
    await manager('post', '/v1/money/assign', { id: twice.items[0].id, to: null }).expect(200);
    expect((await seen(rep)).total).toBe(twice.total);
    expect(await tenancy.withTenant(TENANT, (tx) => tx.notification.count({ where: { kind: 'money.assigned' } }))).toBe(2);
    expect(await tenancy.withTenant(TENANT, (tx) => tx.auditEvent.count({ where: { action: 'money.assigned' } }))).toBe(3);

    // Whoever leaves hands them on with the rest of their work.
    await stack.api('patch', `/v1/users/${rep.id}`, { status: 'disabled', handOverTo: manager.id }).expect(200);
    expect((await manager('get', '/v1/money/findings?mine=true&limit=200').expect(200)).body.total).toBe(twice.total);
    await stack.api('patch', `/v1/users/${manager.id}`, { status: 'disabled' }).expect(200);
    expect(await tenancy.withTenant(TENANT, (tx) => tx.moneyFinding.count({ where: { assigned_to: { not: null } } }))).toBe(0);
  });

  it('gives nothing that comes back to someone who has left, and assigns a very long report', async () => {
    const { tenancy } = await services();
    const kim = await as('rep', 'Kim');
    const save = (body: object) => stack.api('post', '/v1/money/limits', body).expect(200);
    const inTenant = <T>(fn: Parameters<typeof tenancy.withTenant<T>>[1]) => tenancy.withTenant(TENANT, fn);
    const held = () => inTenant((tx) => tx.moneyFinding.count({ where: { assigned_to: kim.id, status: 'open' } }));

    await stack.api('post', '/v1/money/assign', { kind: 'DEAD_STOCK', to: kim.id }).expect(200);
    const [due] = (await stack.api('get', '/v1/money/findings?kind=OVERDUE').expect(200)).body.items;
    await stack.api('post', '/v1/money/assign', { id: due.id, to: kim.id }).expect(200);
    await stack.api('post', `/v1/money/findings/${due.id}`, { status: 'done' }).expect(200);
    expect(await held()).toBeGreaterThan(0);
    await save({ kind: 'DEAD_STOCK', on: false, amount: 100, value: 12 });
    await save({ kind: 'DEAD_STOCK', on: true, amount: 100, value: 12 });
    // Turning a report off and on takes nothing away from somebody who is still here.
    expect(await held()).toBeGreaterThan(0);

    await save({ kind: 'DEAD_STOCK', on: false, amount: 100, value: 12 });
    await stack.api('patch', `/v1/users/${kim.id}`, { status: 'disabled' }).expect(200);
    await save({ kind: 'DEAD_STOCK', on: true, amount: 100, value: 12 });
    await stack.api('post', `/v1/money/findings/${due.id}`, { status: 'open' }).expect(200);
    expect(await inTenant((tx) => tx.moneyFinding.count({ where: { kind: 'DEAD_STOCK', status: 'open' } }))).toBeGreaterThan(0);
    expect(await held()).toBe(0);

    const sam = await as('rep', 'Sam');
    const many = 40_000;
    try {
      await inTenant((tx) => tx.$executeRaw`
        INSERT INTO public.money_findings (tenant_id, kind, fingerprint, amount, happened_on, proof)
        SELECT ${TENANT}::uuid, 'LATE_ORDER', 'many-' || n, 1, now(), '{"title": "Many"}' FROM generate_series(1, ${many}::int) n`);
      await stack.api('post', '/v1/money/assign', { kind: 'LATE_ORDER', to: sam.id }).expect(200);
      expect(await inTenant((tx) => tx.moneyFinding.count({ where: { assigned_to: sam.id } }))).toBeGreaterThanOrEqual(many);
    } finally {
      await inTenant((tx) => tx.$executeRaw`DELETE FROM public.money_findings WHERE fingerprint LIKE 'many-%'`);
      await stack.api('post', '/v1/money/assign', { kind: 'LATE_ORDER', to: null }).expect(200);
    }
  }, 60_000);

  it('empties a report that is turned off, also while it cannot run', async () => {
    const { documents } = await services();
    const open = async () => (await stack.api('get', '/v1/money').expect(200)).body.checks.find((c: any) => c.kind === 'BILL_TWICE').open.count;
    const [coverage, before] = [documents.coverage, await open()];
    expect(before).toBeGreaterThan(0);
    try {
      documents.coverage = async (...a) => {
        const c = await coverage.apply(documents, a);
        return { ...c, kinds: c.kinds.map((k) => (k.kind === 'BILL' ? { ...k, unavailable: 'This user cannot see supplier bills' } : k)) };
      };
      await stack.api('post', '/v1/money/limits', { kind: 'BILL_TWICE', on: true, amount: 5, value: null }).expect(200);
      expect(await open()).toBe(before);
      await stack.api('post', '/v1/money/limits', { kind: 'BILL_TWICE', on: false, amount: 0, value: null }).expect(200);
      expect(await open()).toBe(0);
    } finally {
      documents.coverage = coverage;
    }
    await stack.api('post', '/v1/money/limits', { kind: 'BILL_TWICE', on: true, amount: 0, value: null }).expect(200);
    expect(await open()).toBe(before);
  }, 60_000);

  it('drops a finding once it is put right in the ERP, by a change or by a deletion', async () => {
    const { documents, money } = await services();
    const later = new Date(now.getTime() + 2 * 3_600_000);
    const priced = books.h.planted.find((p) => p.kind === 'BILL_OVER_PRICE')!;
    const twice = books.h.planted.findLast((p) => p.kind === 'BILL_TWICE')!;
    const number = (id: string) => books.h.documents.find((x) => x.id === id)!.theirNumber!;
    expect(await one('BILL_OVER_PRICE', number(priced.about))).toBeDefined();
    // The supplier's credit is worked into the bill, and the second copy of the other one is deleted.
    const order = books.h.documents.find((x) => x.id === bill(priced.about).linkedTransactions[0].id)!;
    bill(priced.about).itemLines.forEach((l: any, i: number) => Object.assign(l, { cost: String(order.lines[i]!.price) }));
    bill(priced.about).updatedAt = new Date().toISOString();
    server.lists.bills = (server.lists.bills as any[]).filter((b) => b.id !== twice.about);
    // An open bill is looked up again by its id. A paid one that disappears is seen when its month is read again.
    const nextMonth = new Date(now.getTime() + 31 * 86_400_000);
    expect(await documents.refresh(TENANT, { now: later })).toBe(true);
    await money.check(TENANT, later);
    expect(await one('BILL_OVER_PRICE', number(priced.about))).toBeUndefined();
    for (let i = 0; i < 5; i++) await documents.refresh(TENANT, { now: nextMonth });
    await money.check(TENANT, nextMonth);
    const { tenancy } = await services();
    expect(await tenancy.withTenant(TENANT, (tx) => tx.erpDocument.count({ where: { erp_document_id: twice.about } }))).toBe(0);
    expect((await findings('gone')).map((f) => f.fingerprint)).toEqual(expect.arrayContaining([priced.about, twice.about]));
  }, 120_000);

  it('says why when QuickBooks refuses a kind of record, and still checks the rest', async () => {
    const { whyNot } = await import('../src/modules/money/money.service.js');
    const kinds = (await (await services()).documents.coverage(TENANT, now)).kinds.map((k) => (k.kind === 'BILL' ? { ...k, unavailable: 'This user cannot see supplier bills' } : k));
    expect(whyNot('BILL_TWICE', { provider: books.provider, kinds })).toBe('This user cannot see supplier bills.');
    expect(whyNot('OVERDUE', { provider: books.provider, kinds })).toBeNull();
    expect(whyNot('DELIVERED_NOT_BILLED', { provider: books.provider, kinds })).toContain('QuickBooks Desktop does not');
  });

  it('counts what each sale lost at the cost of its own day, and takes off what a supplier has credited', async () => {
    const { tenancy } = await services();
    const { CHECKS } = await import('../src/modules/money/checks.js');
    const rollback = new Error('rollback');
    let up: any, before: any, linked: any, equal: any;
    await tenancy.withTenant(TENANT, async (tx) => {
      const [item] = await tx.catalogItem.findMany({ where: { standard_cost: { gt: 0 } }, take: 1 });
      await tx.erpDocument.deleteMany();
      let n = 0;
      const add = (kind: string, ago: number, qty: number, price: number, more: object = {}) => {
        const id = `t${++n}`;
        return tx.erpDocument.create({
          data: {
            tenant_id: TENANT, kind, erp_document_id: id, party_id: kind === 'INVOICE' ? 'c1' : 'v1', party_name: 'P', number: id, doc_date: new Date(now.getTime() - ago * 86_400_000),
            total: qty * price, is_open: false, ...more,
            lines: { create: [{ line_no: 1, erp_item_id: item!.erp_item_id, description: 'x', qty, unit_size: 1, unit_price: price, amount: qty * price }] },
          } as never,
        });
      };
      // The cost goes from 10 to 10.50 and then to 12. A customer pays 15 all along.
      for (const [ago, cost] of [[200, 10], [120, 10.5], [20, 12]] as const) await add('BILL', ago, 100, cost);
      for (const [ago, qty] of [[150, 5], [60, 1000], [5, 10]] as const) await add('INVOICE', ago, qty, 15);
      up = await CHECKS.COST_UP(tx, dayOf(now), limitsOf('COST_UP', {}));
      const order = await add('PURCHASE_ORDER', 12, 100, 11);
      await add('BILL', 10, 100, 12, { links: [`PURCHASE_ORDER:${order.erp_document_id}`] });
      const over = async () => (await CHECKS.BILL_OVER_PRICE(tx, dayOf(now), limitsOf('BILL_OVER_PRICE', {}))).map((f) => f.amount);
      before = await over();
      const credit = await add('VENDOR_CREDIT', 3, 1, 60, { links: [`BILL:t${n}`] });
      linked = await over();
      await tx.erpDocument.update({ where: { id: credit.id }, data: { links: [], total: 100 } });
      equal = await over();
      throw rollback;
    }).catch((err: unknown) => {
      if (err !== rollback) throw err;
    });
    // 1,000 at 50 cents and 10 at 2 dollars.
    expect(up.map((f: any) => f.amount)).toEqual(['520.00']);
    expect([before, linked, equal]).toEqual([['100.00'], ['40.00'], []]);
  });

  it('leaves nothing behind when it is turned off, or off and on, while it reads or checks', async () => {
    const { tenancy, documents, erp, money } = await services();
    const [soon, reader, coverage] = [erp.syncSoon, erp.documentReader, documents.coverage];
    erp.syncSoon = async () => undefined as never;
    const again = async () => {
      await stack.api('post', '/v1/money/records', { on: false }).expect(200);
      await stack.api('post', '/v1/money/records', { on: true }).expect(200);
    };
    const kept = () => tenancy.withTenant(TENANT, async (tx) => [await tx.erpDocument.count(), await tx.moneyFinding.count()]);
    try {
      documents.coverage = async (...a) => {
        const c = await coverage.apply(documents, a);
        documents.coverage = coverage;
        await again();
        return c;
      };
      await money.check(TENANT, now);
      expect(await kept()).toEqual([0, 0]);

      let asked = 0;
      erp.documentReader = (...a) => {
        const ask = reader.apply(erp, a);
        return async (q) => {
          const answer = await ask(q);
          if (++asked === 10) await again();
          return answer;
        };
      };
      expect(await documents.refresh(TENANT, { now })).toBe(false);
      // It goes on to the end of the month it was reading, which is asked for in four parts.
      expect(asked).toBeLessThan(14);
      expect(await kept()).toEqual([0, 0]);
      expect((await documents.coverage(TENANT, now)).kinds.map((k) => k.readBackTo)).toEqual([null, null, null, null, null, null]);
      erp.documentReader = reader;
      expect(await documents.refresh(TENANT, { now })).toBe(true);
      expect((await kept())[0]).toBeGreaterThan(0);
    } finally {
      Object.assign(erp, { syncSoon: soon, documentReader: reader });
      documents.coverage = coverage;
    }
  }, 60_000);

  it('keeps what another reading has finished meanwhile', async () => {
    const { documents, erp } = await services();
    const [soon, reader] = [erp.syncSoon, erp.documentReader];
    erp.syncSoon = async () => undefined as never;
    const complete = async () => (await documents.coverage(TENANT, now)).kinds.filter((k) => k.isComplete).length;
    try {
      await stack.api('post', '/v1/money/records', { on: false }).expect(200);
      await stack.api('post', '/v1/money/records', { on: true }).expect(200);
      let wasOvertaken = false;
      erp.documentReader = (...a) => {
        const ask = reader.apply(erp, a);
        return async (q) => {
          if (!wasOvertaken) {
            wasOvertaken = true;
            await documents.refresh(TENANT, { now });
            expect(await complete()).toBe(6);
          }
          return ask(q);
        };
      };
      await documents.refresh(TENANT, { now, budgetMs: 500 });
      expect(wasOvertaken).toBe(true);
      expect(await complete()).toBe(6);
    } finally {
      Object.assign(erp, { syncSoon: soon, documentReader: reader });
    }
  }, 60_000);

  it('deletes the copy and the findings when an admin turns it off', async () => {
    const { tenancy, documents } = await services();
    await stack.api('post', '/v1/erp/check').expect(200);
    await stack.api('post', '/v1/money/records', { on: false }).expect(200);
    // The connection check has monthly totals of the copy in it.
    expect((await stack.api('get', '/v1/erp/check').expect(200)).body.report).toBeNull();
    const left = await tenancy.withTenant(TENANT, async (tx) => [await tx.erpDocument.count(), await tx.erpDocumentLine.count(), await tx.moneyFinding.count(), await tx.syncCursor.count({ where: { entity: 'documents' } })]);
    expect(left).toEqual([0, 0, 0, 0]);
    expect(await documents.refresh(TENANT, { now })).toBe(false);
  });
});
