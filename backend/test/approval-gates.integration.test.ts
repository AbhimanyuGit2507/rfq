import { afterAll, beforeAll, expect, it } from 'vitest';
import { MatchingService } from '../src/modules/matching/matching.service.js';
import { OrdersService } from '../src/modules/orders/orders.service.js';
import { QuotationsService } from '../src/modules/quotations/quotations.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
let seq = 0;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const post = async (url: string, body: object = {}, status = 201) => (await s.api('post', url, body).expect(status)).body;
const quote = async () => {
  const { quote, version } = await s.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${++seq}`, body: `Please quote\n200 ea 1/2-13 x 2 316 SS hex bolt\n` });
  return { url: `/v1/quotes/${quote.id}`, id: quote.id as string, version };
};
/** A quote with its one line priced under cost, waiting for a manager. */
const underCost = async () => {
  const q = await quote();
  const edited = (await s.api('patch', `${q.url}/lines/${q.version.lines[0].id}`, { rowVersion: q.version.row_version, unitPrice: '0.10' }).expect(200)).body;
  const waiting = await post(`${q.url}/submit`, { rowVersion: edited.version.row_version });
  expect(waiting.version.status).toBe('awaiting_approval');
  return { ...q, version: waiting.version };
};

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog('sku,name,base_uom,list_price,standard_cost\nHB-316,Hex Bolt 1/2-13 x 2 316 Stainless Steel,EA,0.71,0.45');
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(() => s?.close());

it('asks the manager again when a refused or replaced quote is submitted unchanged', async () => {
  const a = await underCost();
  const refused = await post(`${a.url}/reject`, { version: 1, rowVersion: a.version.row_version });
  expect(refused.version.exceptions.map((e: any) => e.code)).toContain('MARGIN_FLOOR_BREACH');
  expect((await post(`${a.url}/submit`, { rowVersion: refused.version.row_version })).version.status).toBe('awaiting_approval');

  const b = await underCost();
  const copy = await post(`${b.url}/new-version`);
  expect((await post(`${b.url}/submit`, { rowVersion: copy.version.row_version })).version.status).toBe('awaiting_approval');
});

it('lets a manager approve only the version they were shown', async () => {
  const q = await underCost();
  const copy = await post(`${q.url}/new-version`);
  const waiting = await post(`${q.url}/submit`, { rowVersion: copy.version.row_version });
  await post(`${q.url}/approve`, { version: 1, rowVersion: q.version.row_version }, 409);
  expect((await post(`${q.url}/approve`, { version: 2, rowVersion: waiting.version.row_version })).version.status).toBe('approved');
});

it('refuses prices, quantities and freight below zero', async () => {
  const { url, version } = await quote();
  const line = `${url}/lines/${version.lines[0].id}`;
  for (const patch of [{ unitPrice: '-1' }, { unitPrice: '0' }, { qty: '0' }, { qty: '-5' }]) {
    await s.api('patch', line, { rowVersion: version.row_version, ...patch }).expect(400);
  }
  await s.api('patch', `${url}/header`, { rowVersion: version.row_version, freight: { mode: 'flat', value: '-400', label: 'Freight' } }).expect(400);
});

it('does not let a low price through beside a submit sent at the same moment', async () => {
  for (let i = 0; i < 4; i++) {
    const { url, version } = await quote();
    const rowVersion = version.row_version;
    await Promise.all([
      s.api('patch', `${url}/lines/${version.lines[0].id}`, { rowVersion, unitPrice: '0.10' }),
      s.api('post', `${url}/submit`, { rowVersion }),
    ]);
    const after = (await s.api('get', url).expect(200)).body.version;
    if (after.status === 'approved') expect(Number(after.lines[0].unit_price)).toBe(0.71);
  }
});

it('keeps a change made while live prices were being fetched', async () => {
  const { url, id, version } = await quote();
  const service = s.get<QuotationsService>(QuotationsService) as any;
  const real = service.erp.fetchLiveSnapshot.bind(service.erp);
  service.erp.fetchLiveSnapshot = async (...args: unknown[]) => {
    service.erp.fetchLiveSnapshot = real;
    await s.api('patch', `${url}/lines/${version.lines[0].id}`, { rowVersion: version.row_version, qty: '500', unitPrice: '0.80' }).expect(200);
    return real(...args);
  };
  await service.refreshLive(TENANT, id);
  const after = (await s.api('get', url).expect(200)).body.version;
  expect([Number(after.lines[0].qty), Number(after.lines[0].unit_price), Number(after.total)]).toEqual([500, 0.8, 400]);
});

it('queues the next step again when an earlier try saved its work and then failed', async () => {
  const { id } = await quote();
  const rfqId = (await inTenant((tx) => tx.quotation.findUniqueOrThrow({ where: { id } }))).rfq_id!;
  const job = { tenantId: TENANT, rfqId, requestId: 'again' };
  const quotes = s.get<QuotationsService>(QuotationsService) as any;
  const matching = s.get<MatchingService>(MatchingService) as any;
  const queued: string[] = [];
  const spy = (queue: any) => {
    const real = queue.add.bind(queue);
    queue.add = async (name: string) => void queued.push(name);
    return () => (queue.add = real);
  };
  const undo = [spy(matching.priceQueue), spy(quotes.rulesQueue), spy(quotes.notifyQueue)];
  const at = (stage: string) => inTenant((tx) => tx.rfq.update({ where: { id: rfqId }, data: { stage } }));
  await at('match.lines');
  await matching.matchLinesForRfq(job);
  await at('price.draft');
  await quotes.runPriceDraft(job);
  await at('rules.check');
  await quotes.runRulesCheck(job);
  undo.forEach((u) => u());
  expect(queued).toEqual(['price.draft', 'rules.check', 'notify.draft']);
});

it('reads the same short answer to two quotes as two answers', async () => {
  const send = (subject: string) => s.sendMail({ from: 'Pat <pat@buyerco.test>', subject, body: 'Please proceed. Pat' });
  await send('Re: Quote Q-1');
  await send('Re: Quote Q-2');
  await send('RE: quote Q-2');
  const rows = await inTenant((tx) => tx.rfq.findMany({ where: { message: { body_text: { contains: 'Please proceed' } } }, orderBy: { received_at: 'asc' } }));
  expect(rows.filter((r) => r.failure_code === 'duplicate')).toHaveLength(1);
});

it('warns when a purchase order number comes in twice, and asks a manager for a price under the floor', async () => {
  const { url, id, version } = await quote();
  await post(`${url}/submit`, { rowVersion: version.row_version });
  const number = (await s.api('get', url).expect(200)).body.quotation.quote_number;
  const order = async (n: number, price: string) => {
    const before = (await s.api('get', '/v1/orders').expect(200)).body.items.length;
    await s.sendMail({
      from: 'Pat <pat@buyerco.test>', subject: `Purchase Order PO-4512 (${n})`, body: `Purchase order PO-4512 for quote ${number}, mail ${n}. List attached.`,
      attachments: [{ name: 'po.csv', content: `Description,Qty,UOM,Unit Price\nHex Bolt 1/2-13 x 2 316 Stainless Steel,200,EA,${price}\n` }],
    });
    for (let i = 0; i < 100; i++) {
      const items = (await s.api('get', '/v1/orders').expect(200)).body.items;
      if (items.length > before) return items.find((o: any) => !o.header?.source && o.created_at === items.map((x: any) => x.created_at).sort().at(-1));
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('No order');
  };
  const first = await order(1, '0.46');
  const diffs = await inTenant((tx) => tx.orderDifference.findMany({ where: { order_id: first.id } }));
  const below = diffs.find((d) => d.kind === 'PRICE_BELOW_QUOTE')!;
  const orders = s.get<OrdersService>(OrdersService);
  const user = (await inTenant((tx) => tx.user.findFirstOrThrow())).id;
  const accept = (canApprove: boolean) => orders.resolveDifference(TENANT, first.id, { diffId: below.id, resolution: 'accept_po' }, user, canApprove);
  await expect(accept(false)).rejects.toThrow(/manager/);
  await accept(true);

  const second = await order(2, '0.71');
  const again = await inTenant((tx) => tx.orderDifference.findMany({ where: { order_id: second.id } }));
  expect(again.find((d) => d.kind === 'DUPLICATE_PO')).toMatchObject({ severity: 'critical' });
  await post(`/v1/orders/${second.id}/approve`, {}, 400);
  expect(id).toBeTruthy();
});
