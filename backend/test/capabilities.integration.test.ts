import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WeeklyService } from '../src/modules/reports/weekly.service.js';
import { SystemMailService } from '../src/modules/mail/system-mail.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const get = async (url: string) => (await s.api('get', url).expect(200)).body;
const post = async (url: string, body: object = {}, status = 201) => (await s.api('post', url, body).expect(status)).body;
const quoteFor = (n: number, qty = 200) => s.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${n}`, body: `Please quote\n${qty} ea 1/2-13 x 2 316 SS hex bolt\n` });

/** Past the rule that a sent quote never changes. */
const asAdmin = async (sql: string, id: string) => {
  const db = new pg.Client({ connectionString: s.adminDbUrl });
  await db.connect();
  await db.query('SET session_replication_role = replica');
  await db.query(sql, [id]);
  await db.end();
};

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,base_uom,list_price,standard_cost',
      'HB-316,A2-50,Hex Bolt 1/2-13 x 2 316 Stainless Steel,EA,0.71,0.45',
      'OLD-316,A2 50,Hex Bolt half inch,EA,0.70,0.45',
      'NC-1,,Lock Nut 3/8-16 Zinc,EA,0.20,',
      'NP-1,,Flat Washer 1/4 Zinc,EA,,0.01',
      'ODD-1,,Shop supplies,EA,5.00,2.00',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(() => s?.close());

it('lists what is wrong with the catalog, with examples', async () => {
  const { checks, items } = await get('/v1/catalog/check');
  const of = (kind: string) => checks.find((c: any) => c.kind === kind);
  expect(items).toBe(5);
  expect(of('same_part_number')).toMatchObject({ count: 1, examples: [{ text: 'A2 50', skus: ['HB-316', 'OLD-316'] }] });
  expect(of('no_price').examples[0].skus).toEqual(['NP-1']);
  expect(of('no_cost').examples[0].skus).toEqual(['NC-1']);
  expect(of('nothing_read').examples.flatMap((e: any) => e.skus)).toContain('ODD-1');
});

it('reads an item list from a file, and says when it is not one', async () => {
  const content = Buffer.from('\uFEFFsku,name\nX-1,"Bolt, long"\n').toString('base64');
  expect((await post('/v1/lists/as-csv', { name: 'items.csv', content })).csvText).toBe('sku,name\nX-1,"Bolt, long"');
  await post('/v1/lists/as-csv', { name: 'items.docx', content }, 400);
});

it('asks about a quantity far under what the customer usually takes', async () => {
  const [customer, item] = await inTenant(async (tx) => [await tx.customer.findFirstOrThrow(), await tx.catalogItem.findFirstOrThrow({ where: { sku: 'HB-316' } })] as const);
  await inTenant((tx) => tx.customerItemHistory.create({ data: { tenant_id: TENANT, customer_id: customer.id, catalog_item_id: item.id, order_count: 5, avg_qty: '2000' } }));
  const { version } = await quoteFor(1, 20);
  const odd = version.exceptions.find((e: any) => e.code === 'QTY_ANOMALY');
  expect(odd).toMatchObject({ severity: 'warning', message: 'They usually order about 2000. This asks for 20.' });
  await inTenant((tx) => tx.customerItemHistory.deleteMany());
});

it('counts results over the days asked for, and leaves unknown margins out of the average', async () => {
  const { quote, version } = await quoteFor(2);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  const { quote: old, version: oldV } = await quoteFor(3);
  await post(`/v1/quotes/${old.id}/submit`, { rowVersion: oldV.row_version });
  await asAdmin(`UPDATE quote_versions SET blended_margin = NULL WHERE quotation_id = $1`, old.id);
  const all = await get('/v1/reports/executive');
  expect(all).toMatchObject({ rfqCount: 3, approvedOrSentCount: 2, totalSentValue: '284.00' });
  expect(all.avgBlendedMargin).toBeCloseTo(0.3662, 3);
  await asAdmin(`UPDATE quote_versions SET approved_at = now() - interval '60 days' WHERE quotation_id = $1`, old.id);
  await asAdmin(`UPDATE rfqs SET received_at = now() - interval '60 days' WHERE id = $1`, old.rfq_id);
  const month = await get('/v1/reports/executive?days=30');
  expect(month).toMatchObject({ rfqCount: 2, approvedOrSentCount: 1, totalSentValue: '142.00' });
  // One row for every day, the empty ones too, so a chart shows the gaps.
  expect(month.over).toMatchObject({ step: 'day' });
  expect(month.over.rows.length).toBeGreaterThanOrEqual(30);
  expect(month.over.rows.at(-1)).toMatchObject({ from: new Date().toISOString().slice(0, 10), requests: 2, quotes: 1, value: '142.00' });
  expect(month.over.rows[3]).toMatchObject({ requests: 0, quotes: 0, value: '0.00' });
  const ever = (await get('/v1/reports/executive')).over;
  expect(ever.step).toBe('month');
  expect(ever.rows.reduce((n: number, r: any) => n + r.requests, 0)).toBe(3);
});

it('says of each customer how much they were quoted, and finds one by number or email domain', async () => {
  const list = async (q = '') => (await get(`/v1/customers${q}`)).items as any[];
  const [quoted] = (await list()).filter((c) => c.quote_count > 0);
  expect(quoted.quote_count).toBeGreaterThanOrEqual(3);
  expect(Date.now() - Date.parse(quoted.last_quoted_at)).toBeLessThan(600_000);
  const same = [expect.objectContaining({ id: quoted.id })];
  expect(await list(`?search=${quoted.email_domains[0]}`)).toEqual(same);
  expect(await list(`?search=${quoted.erp_customer_id}`)).toEqual(same);
  expect(await list('?search=nobody-of-that-name')).toEqual([]);
});

it('writes the confirmation of an approved order from what was agreed', async () => {
  const { quote, version } = await quoteFor(4);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  const known = new Set((await get('/v1/orders')).items.map((o: any) => o.id));
  await s.sendMail({ from: 'Pat <pat@buyerco.test>', subject: 'Purchase Order PO-77', body: `Purchase order PO-77 for quote ${quote.quote_number}. List attached.`,
    attachments: [{ name: 'po.csv', content: 'Description,Qty,UOM,Unit Price\nHex Bolt 1/2-13 x 2 316 Stainless Steel,200,EA,0.71\n' }] });
  let order: any;
  for (let i = 0; i < 100 && !order; i++) {
    await new Promise((r) => setTimeout(r, 100));
    order = (await get('/v1/orders')).items.find((o: any) => !known.has(o.id));
  }
  expect(order.customer.name).toBe((await get(`/v1/orders/${order.id}`)).customer.name);
  expect(order.customer.name).toMatch(/\w/);
  await s.api('get', `/v1/orders/${order.id}/confirmation`).expect(409);
  for (const d of (await get(`/v1/orders/${order.id}`)).differences) if (!d.resolved_at) await post(`/v1/orders/${order.id}/resolve`, { diffId: d.id, resolution: d.data?.needsChoice ? 'remove_line' : 'accept_po' });
  await post(`/v1/orders/${order.id}/approve`);
  const mail = await get(`/v1/orders/${order.id}/confirmation`);
  expect(mail.to).toBe('pat@buyerco.test');
  expect(mail.subject).toContain('PO-77');
  expect(mail.body).toContain('200 EA  HB-316  Hex Bolt 1/2-13 x 2 316 Stainless Steel at $0.71, $142.00');
  expect(mail.body.match(/^- /gm)).toHaveLength(1);
  expect(mail.body).toContain('Total before tax: $142.00');
});

it('emails managers once each Monday morning, unless the workspace turned it off', async () => {
  const mail = s.get(SystemMailService);
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  mail.send = async (to, subject, { text }) => (sent.push({ to, subject, text }), true);
  Object.defineProperty(mail, 'configured', { get: () => true });
  const weekly = s.get(WeeklyService);
  // 8 in the morning in New York, where the workspace is.
  const monday = new Date('2027-01-04T13:05:00Z');
  await weekly.runFor(TENANT, new Date('2027-01-04T11:00:00Z'));
  await weekly.runFor(TENANT, new Date('2027-01-05T13:05:00Z'));
  expect(sent).toHaveLength(0);
  await Promise.all([weekly.runFor(TENANT, monday), weekly.runFor(TENANT, monday)]);
  await weekly.runFor(TENANT, new Date('2027-01-04T15:05:00Z'));
  expect(sent.map((m) => m.to)).toEqual(['admin@acme.test']);
  expect(sent[0]!.text).toMatch(/requests? came in/);

  await s.api('patch', '/v1/settings', { weeklyEmail: false }).expect(200);
  await weekly.runFor(TENANT, new Date('2027-01-11T13:05:00Z'));
  expect(sent).toHaveLength(1);
});

it('puts the exceptions of the week in that email, and which of them are yours', async () => {
  const sent: Array<{ to: string; text: string }> = [];
  s.get(SystemMailService).send = async (to, _subject, mail) => {
    sent.push({ to, text: mail.text });
    return true;
  };
  await s.api('patch', '/v1/settings', { weeklyEmail: true }).expect(200);
  const now = new Date('2027-01-18T13:05:00Z');
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const mail = async (at: Date) => {
    sent.length = 0;
    await s.get(WeeklyService).runFor(TENANT, at);
    return sent[0]?.text ?? '';
  };
  await inTenant(async (tx) => {
    const admin = await tx.user.findFirstOrThrow({ where: { email: 'admin@acme.test' } });
    const add = (kind: string, n: number, amount: number, more: object) =>
      tx.moneyFinding.createMany({
        data: Array.from({ length: n }, (_, i) => ({ tenant_id: TENANT, kind, fingerprint: `week-${kind}-${amount}-${i}`, amount, happened_on: ago(30), proof: {}, first_seen: ago(20), ...more })),
      });
    await add('DEAD_STOCK', 40, 500, {});
    await add('BILL_TWICE', 2, 620, { first_seen: ago(2), assigned_to: admin.id });
    await add('OVERDUE', 3, 100, { first_seen: ago(3) });
    await add('LATE_ORDER', 1, 75, {});
    await add('OVERDUE', 4, 10, { status: 'done', settled_at: ago(1) });
    await add('OVERDUE', 5, 20, { status: 'gone' });
  });
  // Not while the reports are off.
  expect(await mail(now)).not.toMatch(/exception/i);
  await inTenant((tx) => tx.tenantSettings.updateMany({ data: { erp_records: true } }));
  const text = await mail(new Date('2027-01-25T13:05:00Z'));
  expect(text).toContain('46 open exceptions in your ERP records, 0 of them new');
  await inTenant((tx) => tx.tenantSettings.updateMany({ data: { weekly_email_sent_on: null } }));
  const week = await mail(now);
  expect(week).toContain('46 open exceptions in your ERP records, 5 of them new, and 4 resolved');
  // In the order of the page: errors in documents come before a long list of slow stock.
  const reports = ['Possible duplicate bills: 2, $1,240.00', 'Past-due invoices: 3, $300.00', 'Overdue purchase orders: 1, $75.00'];
  expect(reports.map((r) => week.indexOf(r))).toEqual(reports.map((r) => week.indexOf(r)).toSorted((a, b) => a - b));
  expect(reports.every((r) => week.includes(r))).toBe(true);
  expect(week).toContain('Dead stock: 40, $20,000.00');
  expect(week).toContain('2 are assigned to you');
  await inTenant(async (tx) => {
    await tx.moneyFinding.deleteMany();
    await tx.tenantSettings.updateMany({ data: { erp_records: false, weekly_email: false } });
  });
});

describe('the link a buyer accepts a quote from', () => {
  const buyer = () => request(s.app.getHttpServer());
  const approved = async (n: number) => {
    const { quote, version } = await quoteFor(n);
    await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
    return quote.id as string;
  };

  it('can be withdrawn, and a new one still works', async () => {
    const id = await approved(20);
    expect(await get(`/v1/quotes/${id}/buyer-link`)).toEqual({ openUntil: null });
    const { token } = await post(`/v1/quotes/${id}/buyer-link`);
    expect((await get(`/v1/quotes/${id}/buyer-link`)).openUntil).toMatch(/^20/);
    await s.api('delete', `/v1/quotes/${id}/buyer-link`).expect(200);
    expect(await get(`/v1/quotes/${id}/buyer-link`)).toEqual({ openUntil: null });

    const seen = await buyer().get(`/v1/buyer-links/${token}`).expect(404);
    expect(JSON.stringify(seen.body)).toContain('no longer open');
    await buyer().post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' }).expect(404);
    const next = await post(`/v1/quotes/${id}/buyer-link`);
    await buyer().get(`/v1/buyer-links/${next.token}`).expect(200);
  });

  it('is said to be open only as long as the prices are good', async () => {
    const id = await approved(22);
    await post(`/v1/quotes/${id}/buyer-link`);
    const validUntil = (days: number) => {
      const day = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
      return asAdmin(`UPDATE public.quote_versions SET header = '{"validUntil":"${day}"}' WHERE quotation_id = $1`, id).then(() => day);
    };
    const openUntil = async () => (await get(`/v1/quotes/${id}/buyer-link`)).openUntil as string | null;
    const soon = await validUntil(5);
    expect((await openUntil())!.slice(0, 10)).toBe(soon);
    const later = await validUntil(60);
    expect((await openUntil())!.slice(0, 10) < later).toBe(true);
    await validUntil(-5);
    expect(await openUntil()).toBeNull();
    await validUntil(30);
    await inTenant((tx) => tx.quotation.update({ where: { id }, data: { outcome: 'lost' } }));
    expect(await openUntil()).toBeNull();
  });

  it('makes one order when accept is pressed twice at the same moment', async () => {
    const id = await approved(21);
    const { token } = await post(`/v1/quotes/${id}/buyer-link`);
    const answers = await Promise.all([1, 2, 3].map(() => buyer().post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat' })));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409, 409]);
    expect((await get('/v1/orders')).items.filter((o: any) => o.quote_id === id)).toHaveLength(1);
    expect((await get(`/v1/quotes/${id}/buyer-responses`)).items).toHaveLength(1);
  });
});

it('shows an emailed answer on the quote it is about, and the quote on the answer', async () => {
  const { quote, version } = await quoteFor(30);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  const known = new Set((await get('/v1/rfqs')).items.map((r: any) => r.id));
  await s.sendMail({ from: 'Pat <pat@buyerco.test>', subject: `Re: ${quote.quote_number}`, body: 'Can you do 300 instead of 200?' });
  let answer: any;
  for (let i = 0; i < 100 && !answer; i++) {
    await new Promise((r) => setTimeout(r, 100));
    answer = (await get('/v1/rfqs')).items.find((r: any) => !known.has(r.id));
  }
  expect((await get(`/v1/rfqs/${answer.id}`)).about).toEqual({ quotationId: quote.id, quoteNumber: quote.quote_number, rfqId: quote.rfq_id });
  const { items } = await get(`/v1/quotes/${quote.id}/buyer-responses`);
  expect(items).toEqual([expect.objectContaining({ action: 'email', buyerName: 'Pat', note: 'Can you do 300 instead of 200?', rfqId: answer.id })]);
});

it('names items that usually go with the ones on the quote', async () => {
  const [hb, nut, washer] = await inTenant((tx) => Promise.all(['HB-316', 'NC-1', 'ODD-1'].map((sku) => tx.catalogItem.findFirstOrThrow({ where: { sku } }))));
  const { quote } = await quoteFor(40);
  const together = async () => (await get(`/v1/quotes/${quote.id}/goes-with`)).items;
  /** A quote that went out some time ago. */
  const sent = (n: number, items: any[], daysAgo = 20) =>
    inTenant(async (tx) => {
      const q = await tx.quotation.create({ data: { tenant_id: TENANT, quote_number: `Q-2020-${String(n).padStart(6, '0')}`, status: 'sent' } });
      const v = await tx.quoteVersion.create({ data: { tenant_id: TENANT, quotation_id: q.id, version: 1, status: 'draft', header: {} } });
      for (const [i, item] of items.entries()) {
        await tx.quoteLine.create({ data: { tenant_id: TENANT, version_id: v.id, line_no: i + 1, catalog_item_id: item.id, qty: '10', uom: 'EA', base_qty: '10', unit_price: '1', extended_price: '10', price_source: 'MANUAL' } });
      }
      await tx.quoteVersion.update({ where: { id: v.id }, data: { status: 'sent', sent_at: new Date(Date.now() - daysAgo * 86_400_000) } });
    });
  await sent(1, [hb, nut]);
  await sent(2, [hb, nut]);
  expect(await together()).toEqual([]);
  await sent(3, [hb, nut]);
  await sent(4, [hb, washer]);
  await sent(5, [nut]);
  await sent(6, [hb, washer], 900);
  await sent(7, [hb, washer], 900);
  // Five went out with HB-316: these four, and the one a buyer accepted online further up.
  expect(await together()).toEqual([expect.objectContaining({ id: nut!.id, sku: 'NC-1', withSku: 'HB-316', times: 3, of: 5 })]);
});

it('says which quote and customer a follow-up is about', async () => {
  const { quote, version } = await quoteFor(90);
  await post(`/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version });
  await post(`/v1/quotes/${quote.id}/mark-sent`, {});
  const mine = (await get('/v1/followups')).items.filter((f: any) => f.quotation_id === quote.id);
  expect(mine.length).toBeGreaterThan(0);
  expect(mine[0]).toMatchObject({ quoteNumber: quote.quote_number, customerName: expect.stringMatching(/\w/), total: '142.00' });
});

it('says whose wording was remembered', async () => {
  const { items } = await get('/v1/aliases');
  expect(items.length).toBeGreaterThan(0);
  expect(items[0]).toMatchObject({ customerName: 'BuyerCo' });
});
