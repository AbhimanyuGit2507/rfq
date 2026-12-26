import fs from 'node:fs';
import { type Distributor, dummyDistributor, type TradingHistory, tradingHistory } from '@cd/eval';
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

  it('then copies every document, line by line', async () => {
    const { documents, tenancy } = await services();
    await stack.api('post', '/v1/money/records', { on: true }).expect(200);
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
    expect(lines[0]).toBe('Report,Exception,Details,Date,Amount,Note,Reviewed by,Reviewed on');
    expect(lines).toHaveLength(body.total + 1);
    expect(text).toContain(Number(body.items[0].amount).toFixed(2));
    await stack.api('get', '/v1/money/findings.csv?kind=NOPE').expect(400);
  });

  it('tells managers once, and reps never see it', async () => {
    const { tenancy } = await services();
    const told = await tenancy.withTenant(TENANT, (tx) => tx.notification.findMany({ where: { kind: 'money.found' } }));
    const people = await tenancy.withTenant(TENANT, (tx) => tx.user.findMany({ where: { id: { in: told.map((t) => t.user_id!) } }, select: { role: true } }));
    expect(told.length).toBeGreaterThan(0);
    // The checks ran three times by now.
    expect(new Set(told.map((t) => t.user_id)).size).toBe(told.length);
    expect(people.every((r) => r.role === 'manager' || r.role === 'admin')).toBe(true);

    const as = async (role: string) => {
      const [id, email] = [crypto.randomUUID(), `${role}-money@acme.test`];
      await tenancy.withTenant(TENANT, (tx) => tx.user.create({ data: { id, tenant_id: TENANT, name: role, email, role } }));
      await stack.get(PlatformService).createIdentity(id, TENANT, email, await stack.get(AuthService).hashPassword('A-long-password-1'));
      const res = await request(stack.app.getHttpServer()).post('/v1/auth/login').send({ email, password: 'A-long-password-1' }).expect(200);
      return (method: 'get' | 'post', url: string, body?: object) =>
        request(stack.app.getHttpServer())[method](url).set('Cookie', res.headers['set-cookie'] as unknown as string[]).set('X-CSRF-Token', res.body.csrfToken).send(body);
    };
    const [rep, manager] = [await as('rep'), await as('manager')];
    await rep('get', '/v1/money').expect(403);
    await rep('get', '/v1/money/findings').expect(403);
    await rep('get', '/v1/money/findings.csv?kind=DEAD_STOCK').expect(403);
    await manager('get', '/v1/money').expect(200);
    await manager('post', '/v1/money/records', { on: false }).expect(403);
  });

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
      up = await CHECKS.COST_UP(tx, dayOf(now));
      const order = await add('PURCHASE_ORDER', 12, 100, 11);
      await add('BILL', 10, 100, 12, { links: [`PURCHASE_ORDER:${order.erp_document_id}`] });
      const over = async () => (await CHECKS.BILL_OVER_PRICE(tx, dayOf(now))).map((f) => f.amount);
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

  it('deletes the copy and the findings when an admin turns it off', async () => {
    const { tenancy, documents } = await services();
    await stack.api('post', '/v1/money/records', { on: false }).expect(200);
    const left = await tenancy.withTenant(TENANT, async (tx) => [await tx.erpDocument.count(), await tx.erpDocumentLine.count(), await tx.moneyFinding.count(), await tx.syncCursor.count({ where: { entity: 'documents' } })]);
    expect(left).toEqual([0, 0, 0, 0]);
    expect(await documents.refresh(TENANT, { now })).toBe(false);
  });
});
