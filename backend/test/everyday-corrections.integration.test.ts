import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** What people change and look up every day besides the quote itself. */
let s: Stack;
let customer: string;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
async function call(method: 'get' | 'post' | 'patch' | 'delete', url: string, body: object = {}, status?: number) {
  const res = await s.api(method, url, method === 'get' ? undefined : body);
  expect(res.status, JSON.stringify(res.body)).toBe(status ?? (method === 'post' ? 201 : 200));
  return res.body;
}
const quote = (subject: string, body: string) => s.quoteFor({ from: 'Pat Lee <pat@buyerco.test>', subject, body });

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    [
      'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,BX,50,1.50,0.90',
      'NUT-8812,A3,Hex Nut 1/2-13 Grade 8 Yellow Zinc,fasteners,EA,,,0.50,0.20',
    ].join('\n'),
  );
  await s.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
  customer = (await call('get', '/v1/customers')).items[0].id;
});
afterAll(() => s?.close());

it('says when a list goes on', async () => {
  await quote('First', 'Please quote\n1 EA HB-304\n');
  await quote('Second', 'Please quote\n2 EA NUT-8812\n');
  const one = await call('get', '/v1/rfqs?limit=1');
  expect(one).toMatchObject({ hasMore: true, items: [{ subject: 'Second' }] });
  expect(await call('get', '/v1/rfqs?limit=2')).toMatchObject({ hasMore: false });

  const rfqs = (await call('get', '/v1/rfqs')).items as Array<{ id: string; quotationId: string }>;
  await inTenant(async (tx) => {
    for (const [i, status] of ['pending_review', 'written', 'written'].entries()) {
      await tx.inboundOrder.create({ data: { tenant_id: TENANT, rfq_id: rfqs[0]!.id, status, header: {}, created_at: new Date(Date.now() - (3 - i) * 60_000) } });
    }
    for (const [step, status] of [[3, 'sent'], [7, 'scheduled'], [14, 'scheduled']] as const) {
      await tx.followup.create({ data: { tenant_id: TENANT, quotation_id: rfqs[0]!.quotationId, step, status, due_at: new Date(Date.now() + step * 86_400_000) } });
    }
  });
  expect(await call('get', '/v1/orders?limit=2')).toMatchObject({ hasMore: true });
  // The order to check is the oldest, and is found all the same.
  const toCheck = await call('get', '/v1/orders?status=pending_review&limit=2');
  expect(toCheck).toMatchObject({ hasMore: false, items: [{ status: 'pending_review' }] });
  // Work comes with the most urgent first, the past with the newest first.
  expect((await call('get', '/v1/followups?status=scheduled&limit=1'))).toMatchObject({ hasMore: true, items: [{ step: 7 }] });
  expect((await call('get', '/v1/followups?limit=1'))).toMatchObject({ hasMore: true, items: [{ step: 14 }] });
});

it('lets the text of a follow-up be changed before it goes out', async () => {
  const f = await inTenant(async (tx) => {
    const row = await tx.followup.findFirstOrThrow({ where: { status: 'scheduled' } });
    return tx.followup.update({ where: { id: row.id }, data: { status: 'drafted', draft_subject: 'Old', draft_body: 'Old text' } });
  });
  expect(await call('patch', `/v1/followups/${f.id}`, { subject: 'New', body: 'New text' })).toMatchObject({ draft_subject: 'New', draft_body: 'New text' });
  await call('patch', `/v1/followups/${f.id}`, { subject: '', body: 'x' }, 400);
  await call('post', `/v1/followups/${f.id}/skip`);
  await call('patch', `/v1/followups/${f.id}`, { subject: 'Late', body: 'x' }, 409);
});

it('lets a customer’s details be changed, but not what the ERP keeps', async () => {
  await call('patch', `/v1/customers/${customer}`, { name: 'Buyer Company', terms: 'Net 45', emailDomains: ['BuyerCo.test ', 'pat@buyer.example'] });
  expect((await call('get', `/v1/customers/${customer}`)).customer).toMatchObject({ name: 'Buyer Company', terms: 'Net 45', email_domains: ['buyerco.test', 'buyer.example'], owner_user_id: null });
  await call('patch', `/v1/customers/${customer}`, { name: ' ' }, 400);
  await call('patch', `/v1/customers/${customer}`, { emailDomains: ['not a domain'] }, 400);

  const person = await call('post', `/v1/customers/${customer}/contacts`, { name: 'Sam', email: 'sam@buyerco.test' });
  await call('delete', `/v1/customers/${customer}/contacts/${person.id}`);
  expect((await call('get', `/v1/customers/${customer}`)).customer.contacts.map((c: { id: string }) => c.id)).not.toContain(person.id);

  await inTenant((tx) => tx.erpConnection.create({ data: { tenant_id: TENANT, provider: 'QBD_CONDUCTOR', status: 'connected' } }));
  expect(await call('get', `/v1/customers/${customer}`)).toMatchObject({ keptByErp: true });
  const refused = await call('patch', `/v1/customers/${customer}`, { name: 'Another name' }, 400);
  expect(refused.error.message).toMatch(/ERP/);
  await call('patch', `/v1/customers/${customer}`, { emailDomains: ['buyerco.test'] });
  await inTenant((tx) => tx.erpConnection.deleteMany());
});

it('says whose a price rule is, and lets it be changed and deleted', async () => {
  const rule = await call('post', '/v1/price-rules', { ruleType: 'PCT_OFF_LIST', rulePayload: { pct: '15' }, customerId: customer, priority: 100 });
  await call('patch', `/v1/price-rules/${rule.id}`, { rulePayload: { pct: '20' } });
  const [listed] = (await call('get', '/v1/price-rules')).items;
  expect(listed).toMatchObject({ id: rule.id, customerName: 'Buyer Company', itemSku: null, rule_payload: { pct: '20' } });
  await call('patch', `/v1/price-rules/${rule.id}`, { priority: 'first' }, 400);
  await call('delete', `/v1/price-rules/${rule.id}`);
  expect((await call('get', '/v1/price-rules')).items).toEqual([]);
});

it('counts the exceptions that are open now, not when the notice was made', async () => {
  await inTenant(async (tx) => {
    for (const count of [300, 274]) await tx.notification.create({ data: { tenant_id: TENANT, user_id: null, kind: 'money.found', payload: { count } } });
  });
  expect((await call('get', '/v1/notifications')).items.filter((n: { kind: string }) => n.kind === 'money.found')).toEqual([]);
  await inTenant((tx) =>
    tx.moneyFinding.create({
      data: { tenant_id: TENANT, kind: 'shipped_not_billed', fingerprint: 'f1', amount: '10', happened_on: new Date(), proof: {} },
    }),
  );
  const found = (await call('get', '/v1/notifications')).items.filter((n: { kind: string }) => n.kind === 'money.found');
  expect(found).toMatchObject([{ payload: { count: 1 } }]);
});

it('keeps why a quote was lost, the lead time and the notes', async () => {
  const { quote: q, version } = await quote('Details', 'Please quote\n5 EA HB-304\n');
  const url = `/v1/quotes/${q.id}`;
  const noted = await call('patch', `${url}/header`, { rowVersion: version.row_version, notes: 'Made to order' });
  const timed = await call('patch', `${url}/lines/${version.lines[0].id}`, { rowVersion: noted.version.row_version, leadTimeDays: 12 });
  expect(timed.version).toMatchObject({ header: { notes: 'Made to order' }, lines: [{ lead_time_days: 12, qty: '5' }] });
  await call('post', `${url}/submit`, { rowVersion: timed.version.row_version });
  await call('post', `${url}/mark-sent`);
  await call('post', `${url}/outcome`, { outcome: 'lost', reason: 'Price' });
  expect((await inTenant((tx) => tx.quotation.findUniqueOrThrow({ where: { id: q.id } }))).outcome_reason).toBe('Price');
});

it('tells which quote a supplier request is for, and which prices it could not place', async () => {
  const { quote: q, version } = await quote('Suppliers', 'Please quote\n5 EA HB-304\n6 EA NUT-8812\n');
  const vendor = await call('post', '/v1/vendors', { erpVendorId: 'V-1', name: 'Supply Inc' });
  const { items } = await call('post', `/v1/quotes/${q.id}/vendor-requests`, { lineIds: version.lines.map((l: { id: string }) => l.id), vendorIds: [vendor.id] });
  const listed = await call('get', '/v1/vendor-requests');
  expect(listed.hasMore).toBe(false);
  expect(listed.items[0]).toMatchObject({ id: items[0].id, quoteNumber: q.quote_number, rfqId: expect.any(String) });

  vi.spyOn(s.get(LlmService), 'run').mockResolvedValueOnce({
    output: { validUntil: null, freightAmount: null, lines: [{ lineRef: 'none', description: 'Lock washer', unitPrice: '0.10', uom: 'EA', leadTimeDays: 3, moq: null }] },
  } as never);
  const read = await call('post', `/v1/vendor-requests/${items[0].id}/parse-reply`, { replyText: 'Lock washers are 0.10 each' });
  expect(read).toMatchObject({ lines: [], unplacedLines: ['Lock washer'] });
});

it('shows the customer a person chose, on the request and in the list', async () => {
  const { quote: q, version } = await s.quoteFor({ from: 'Lee <lee@stranger.test>', subject: 'Stranger', body: 'Please quote\n5 EA HB-304\n' });
  await call('patch', `/v1/quotes/${q.id}/header`, { rowVersion: version.row_version, customerId: customer });
  const listed = (await call('get', '/v1/rfqs')).items.find((r: { subject: string }) => r.subject === 'Stranger');
  expect(listed.customerName).toBe('Buyer Company');
  expect((await call('get', `/v1/rfqs/${listed.id}`)).customerName).toBe('Buyer Company');
});
