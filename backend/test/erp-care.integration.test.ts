import { describeNotice, limitsOf } from '@cd/contracts';
import { dummyDistributor } from '@cd/eval';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getConfig } from '../src/common/config.js';
import { decryptAesGcm } from '../src/common/crypto.js';
import { ErpDocumentsService } from '../src/modules/erp/erp-documents.service.js';
import { ErpSyncProcessor } from '../src/modules/erp/erp-sync.processor.js';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { MoneyService } from '../src/modules/money/money.service.js';
import { CHECKS } from '../src/modules/money/checks.js';
import { ResultsService } from '../src/modules/reports/results.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';
import { PretendQuickBooks } from './quickbooks-server.js';

/** What goes wrong with a connection over months, when nobody is looking at it. */
const DAY = 86_400_000;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const credentials = { conductorApiKey: 'sk_made_up', endUserId: 'end_usr_made_up' };

let s: Stack;
let erp: ErpService;
let documents: ErpDocumentsService;
const d = dummyDistributor({ items: 40, customers: 8, requests: 0 });
const qb = new PretendQuickBooks(d);
const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, work);
const sync = (entity: string, mode = 'delta') => s.api('post', '/v1/erp/sync', { entity, mode });
const customer = (id: string) => inTenant((tx) => tx.customer.findFirstOrThrow({ where: { erp_customer_id: id } }));
const notices = (kind: string) => inTenant((tx) => tx.notification.findMany({ where: { kind } }));

beforeAll(async () => {
  for (const list of ['invoices', 'sales-receipts', 'credit-memos', 'bills', 'vendor-credits', 'purchase-orders']) qb.lists[list] = [];
  qb.install();
  s = await startStack();
  erp = s.get(ErpService);
  documents = s.get(ErpDocumentsService);
  // Nothing reads by itself here, so that each test says what is read and when.
  vi.spyOn(erp, 'syncSoon').mockResolvedValue();
  await s.api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials }).expect(201);
  for (const entity of ['catalog', 'customers', 'price_rules']) await sync(entity, 'full').expect(201);
}, 120_000);
afterAll(async () => {
  await s?.close();
  qb.uninstall();
});
afterEach(() => {
  Object.assign(qb, { down: false, revoked: false });
});

const invoice = (id: string, more: object = {}) => ({
  id, updatedAt: new Date().toISOString(), transactionDate: dayOf(new Date(Date.now() - 40 * DAY)), dueDate: dayOf(new Date(Date.now() - 10 * DAY)), refNumber: id, customer: { id: 'CUS-0', fullName: d.customers[0]!.name },
  isPending: false, isPaid: false, subtotal: '500.00', salesTaxTotal: '0.00', balanceRemaining: '500.00', currency: null, exchangeRate: null, linkedTransactions: [], lines: [], lineGroups: [], ...more,
});

describe('a key that is not valid any more', () => {
  const overdue = async () => {
    await inTenant((tx) => tx.syncCursor.updateMany({ data: { last_success_at: new Date(Date.now() - 2 * 3_600_000) } }));
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
  };

  it('is shown on the connection and told to the admins once', async () => {
    qb.revoked = true;
    await overdue();
    await overdue();
    expect((await s.api('get', '/v1/erp/health').expect(200)).body).toMatchObject({ ok: false, message: expect.stringContaining('not valid any more') });
    const told = await notices('erp.refused');
    expect(told).toHaveLength(1);
    expect(told[0]!.payload).toMatchObject({ erp: 'QuickBooks Desktop', reason: expect.stringContaining('not valid any more') });
    expect(describeNotice('erp.refused', told[0]!.payload as never)).toMatchObject({ title: 'QuickBooks Desktop refused the connection', to: '/settings/erp' });
  });

  it('works again by itself once the key does, and is news again another day', async () => {
    await overdue();
    expect((await s.api('get', '/v1/erp/health').expect(200)).body.ok).toBe(true);
    qb.revoked = true;
    await overdue();
    expect(await notices('erp.refused')).toHaveLength(1);
    await inTenant((tx) => tx.notification.updateMany({ data: { created_at: new Date(Date.now() - 2 * DAY) } }));
    qb.revoked = false;
    await overdue();
    qb.revoked = true;
    await overdue();
    expect(await notices('erp.refused')).toHaveLength(2);
  });

  it('says so too when the computer has been off for days, not when it is off for a weekend', async () => {
    await overdue();
    qb.down = true;
    await overdue();
    const silentFor = (hours: number) => inTenant((tx) => tx.syncCursor.updateMany({ data: { last_success_at: new Date(Date.now() - hours * 3_600_000) } }));
    await silentFor(62);
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    expect(await notices('erp.offline')).toHaveLength(0);
    await silentFor(73);
    for (let i = 0; i < 2; i++) await s.get(ErpSyncProcessor).syncTenant(TENANT);
    expect(await notices('erp.offline')).toHaveLength(1);
  });

  it('gives the reason of a run that failed', async () => {
    qb.revoked = true;
    await sync('customers').expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    const [last] = (await s.api('get', '/v1/erp/sync-runs').expect(200)).body.items;
    expect(last).toMatchObject({ status: 'failed', reason: expect.stringContaining('not valid any more') });
    expect(last.errors).toBeUndefined();
  });
});

describe('customers', () => {
  it('that are gone from the ERP are not offered any more, and come back when it has them again', async () => {
    const all = qb.lists.customers!;
    const manual = (await s.api('post', '/v1/customers', { name: 'Typed in here', emailDomains: ['typed.test'] }).expect(201)).body;
    qb.lists.customers = all.filter((c) => c.id !== 'CUS-3');
    await sync('customers').expect(201);
    expect((await customer('CUS-3')).is_active).toBe(true);
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-3')).is_active).toBe(false);
    expect(await inTenant((tx) => tx.customer.findFirstOrThrow({ where: { id: manual.id } }))).toMatchObject({ is_active: true });
    qb.lists.customers = all;
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-3')).is_active).toBe(true);
  });

  it('are read in full once a week, as items are', async () => {
    await inTenant(async (tx) => {
      await tx.syncRun.updateMany({ where: { mode: 'full', entity: 'customers' }, data: { started_at: new Date(Date.now() - 10 * DAY) } });
      await tx.syncCursor.updateMany({ where: { entity: 'customers' }, data: { last_success_at: new Date(Date.now() - 10 * DAY) } });
    });
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    const last = await inTenant((tx) => tx.syncRun.findFirstOrThrow({ where: { entity: 'customers' }, orderBy: { started_at: 'desc' } }));
    expect(last).toMatchObject({ mode: 'full', status: 'success' });
  });

  it('are known by a new address in the ERP, and stay without one that was taken off here', async () => {
    const row = qb.lists.customers!.find((c) => c.id === 'CUS-1')!;
    const [first] = (await customer('CUS-1')).email_domains;
    await s.api('patch', `/v1/customers/${(await customer('CUS-1')).id}`, { emailDomains: ['by-hand.test'] }).expect(200);
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-1')).email_domains).toEqual(['by-hand.test']);
    row.email = 'buyer@moved.test';
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-1')).email_domains.sort()).toEqual(['by-hand.test', 'moved.test']);
    expect(first).toBeTruthy();
  });

  it('keep the address of a job when only the customer above it was changed', async () => {
    const parent = qb.lists.customers!.find((c) => c.id === 'CUS-3')!;
    qb.lists.customers!.push({ ...parent, id: 'JOB-9', name: 'Dock 9', fullName: `${parent.fullName ?? parent.name}:Dock 9`, email: 'site@dock-nine.test', updatedAt: '2020-01-01T00:00:00Z' });
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-3')).email_domains).toContain('dock-nine.test');
    parent.updatedAt = new Date(Date.now() + 60_000).toISOString();
    await sync('customers').expect(201);
    expect((await customer('CUS-3')).email_domains).toContain('dock-nine.test');
    // The full list says so when the job is really gone.
    qb.lists.customers = qb.lists.customers!.filter((c) => c.id !== 'JOB-9');
    await sync('customers', 'full').expect(201);
    expect((await customer('CUS-3')).email_domains).not.toContain('dock-nine.test');
  });
});

describe('invoices and bills', () => {
  it('that change while the first long read goes on are not missed', async () => {
    qb.lists.invoices = [invoice('N1')];
    await s.api('post', '/v1/money/records', { on: true }).expect(200);
    const start = new Date();
    await documents.refresh(TENANT, { now: start, budgetMs: 60_000 });
    // Changed now, while months are still being read. Then more of the first read, a quarter of an hour later.
    const since = async () => ((await inTenant((tx) => tx.syncCursor.findFirstOrThrow({ where: { entity: 'documents' } }))).cursor ?? '') as string;
    const before = JSON.parse(await since());
    await inTenant(async (tx) => {
      const c = await tx.syncCursor.findFirstOrThrow({ where: { entity: 'documents' } });
      const state = JSON.parse(c.cursor!);
      const months = state.INVOICE.months;
      delete months[Object.keys(months)[0]!];
      await tx.syncCursor.update({ where: { id: c.id }, data: { cursor: JSON.stringify(state) } });
    });
    await documents.refresh(TENANT, { now: new Date(start.getTime() + 15 * 60_000), budgetMs: 60_000 });
    const after = JSON.parse(await since());
    expect(after.INVOICE.since).toBe(before.INVOICE.since);
  });

  it('on a job count for the customer the job is for', async () => {
    const name = d.customers[2]!.name;
    qb.lists.invoices = [invoice('J1', { customer: { id: 'JOB-1', fullName: `${name}:Dock 4` } }), invoice('J2', { customer: { id: 'CUS-2', fullName: name } })];
    await documents.refresh(TENANT, { now: new Date(Date.now() + 3 * 3_600_000) });
    const rows = await inTenant((tx) => tx.erpDocument.findMany({ where: { erp_document_id: { in: ['J1', 'J2'] } }, select: { party_id: true, party_name: true } }));
    expect(rows).toEqual([{ party_id: 'CUS-2', party_name: name }, { party_id: 'CUS-2', party_name: name }]);
  });

  it('say which check could not be finished, instead of that nothing was found', async () => {
    const money = s.get(MoneyService);
    const real = CHECKS.OVERDUE;
    const state = async () => (await s.api('get', '/v1/money').expect(200)).body.checks.find((c: { kind: string }) => c.kind === 'OVERDUE');
    CHECKS.OVERDUE = async () => {
      throw new Error('canceling statement due to statement timeout');
    };
    try {
      await money.check(TENANT, new Date());
    } finally {
      CHECKS.OVERDUE = real;
    }
    expect((await state()).failedAt).toEqual(expect.any(String));
    await money.check(TENANT, new Date());
    expect((await state()).failedAt).toBeNull();
  });

  it('that come every month are not the same bill entered twice', async () => {
    const found = await inTenant(async (tx) => {
      const bill = (their_number: string, ago: number, total: number, party = 'v1') =>
        tx.erpDocument.create({
          data: { tenant_id: TENANT, kind: 'BILL', erp_document_id: `${party}-${their_number}-${ago}`, party_id: party, party_name: party, number: their_number, their_number, doc_date: new Date(Date.now() - ago * DAY), total, is_open: false } as never,
        });
      for (const [n, ago] of [['Jan 2026', 90], ['Feb 2026', 60], ['Mar 2026', 30]] as const) await bill(n, ago, 1000);
      for (const ago of [95, 64, 33]) await bill('RENT', ago, 4000, 'v2');
      // A utility prints the account number on every bill.
      for (const ago of [96, 65, 34]) await bill('ACCT 4471-22', ago, 250, 'v3');
      await bill('INV-10442', 50, 700, 'v4');
      await bill('10442', 45, 700, 'v4');
      await bill('RENT', 33, 900, 'v5');
      await tx.erpDocument.updateMany({ where: { party_id: 'v5' }, data: { erp_document_id: 'v5-a' } });
      await bill('RENT', 33, 900, 'v5');
      const rows = await CHECKS.BILL_TWICE(tx, dayOf(new Date()), limitsOf('BILL_TWICE', {}));
      await tx.erpDocument.deleteMany({ where: { party_id: { in: ['v1', 'v2', 'v3', 'v4', 'v5'] } } });
      return rows.map((r) => r.fingerprint.slice(0, 2)).sort();
    });
    expect(found).toEqual(['v4', 'v5']);
  });
});

it('counts a win in the month it was won, not in the month of the quote', async () => {
  const [from, to] = [new Date(Date.now() - 7 * DAY), new Date(Date.now() + 1000)];
  const between = () => inTenant((tx) => s.get(ResultsService).between(tx, from, to));
  const quote = await inTenant((tx) => tx.quotation.create({ data: { tenant_id: TENANT, quote_number: 'Q-2026-700001', status: 'sent', created_at: new Date(Date.now() - 60 * DAY), updated_at: new Date(Date.now() - 60 * DAY) } }));
  const recent = await inTenant((tx) => tx.quotation.create({ data: { tenant_id: TENANT, quote_number: 'Q-2026-700002', status: 'sent' } }));
  await s.api('post', `/v1/quotes/${quote.id}/outcome`, { outcome: 'won' }).expect((r) => expect(r.status).toBeLessThan(300));
  expect(await between()).toMatchObject({ wonCount: 1, winRate: 1 });
  await s.api('post', `/v1/quotes/${recent.id}/outcome`, { outcome: 'lost' }).expect((r) => expect(r.status).toBeLessThan(300));
  expect(await between()).toMatchObject({ wonCount: 1, winRate: 0.5 });
});

it('can be disconnected, which stops everything and forgets the key', async () => {
  const asking = (await erp.getActiveConnection(TENANT))!;
  await s.api('delete', '/v1/erp/connection').expect(200);
  const row = await inTenant((tx) => tx.erpConnection.findFirstOrThrow({}));
  expect(row.status).toBe('disconnected');
  // A check that began before is answered now.
  await erp['recordHealth'](TENANT, asking, false, { ok: false });
  expect((await inTenant((tx) => tx.erpConnection.findFirstOrThrow({}))).status).toBe('disconnected');
  const config = getConfig();
  expect(JSON.parse(decryptAesGcm(row.credentials_enc!, config.TOKEN_ENCRYPTION_KEY))).toEqual({ endUserId: credentials.endUserId });
  const asked = qb.log.length;
  await s.get(ErpSyncProcessor).syncTenant(TENANT);
  expect(qb.log.length).toBe(asked);
  expect((await s.api('get', '/v1/erp/health').expect(200)).body.provider ?? 'CSV').toBe('CSV');
  // The items and customers stay: quotes are made with them, and saved as files from now on.
  expect(await inTenant((tx) => tx.catalogItem.count({ where: { is_active: true } }))).toBeGreaterThan(30);
  await s.api('delete', '/v1/erp/connection').expect(404);
  await s.api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials }).expect(201);
});

it('keeps the date of a cost that is the same as before', async () => {
  const day = new Date('2025-01-01');
  const sold = () => inTenant((tx) => tx.catalogItem.findFirstOrThrow({ where: { standard_cost: { gt: 0 } }, orderBy: { sku: 'asc' } }));
  await inTenant((tx) => tx.catalogItem.updateMany({ data: { cost_updated_at: day } }));
  await sync('catalog', 'full').expect(201);
  const item = await sold();
  expect(item.cost_updated_at).toEqual(day);

  await inTenant((tx) => tx.catalogItem.update({ where: { id: item.id }, data: { standard_cost: '0.01' } }));
  await sync('catalog', 'full').expect(201);
  expect((await sold()).cost_updated_at!.getTime()).toBeGreaterThan(day.getTime());
});
