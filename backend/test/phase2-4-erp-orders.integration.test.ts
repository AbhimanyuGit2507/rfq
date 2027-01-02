import crypto from 'node:crypto';
import { ErpConnectorError, type ErpConnector, type QbdBenchState } from '@cd/connectors';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { RedisService } from '../src/modules/redis/redis.service.js';
import { TenancyService, TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { startStack, Stack, TENANT } from './harness.js';

describe('ERP write-back and purchase orders', () => {
  let stack: Stack;
  let api: Stack['api'];
  let erp: ErpService;
  let tenancy: TenancyService;
  let customerId: string;
  let boltId: string;

  const item = (erpItemId: string, sku: string, name: string, listPrice: string) => ({
    erpItemId,
    sku,
    name,
    baseUom: 'EA',
    uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
    listPrice,
    standardCost: '1.10',
    qtyOnHand: '250',
    qtyAvailable: '250',
    isActive: true,
  });
  /** Stands in for the tenant's QuickBooks company file. */
  const qb: QbdBenchState = {
    online: true,
    items: [
      item('QBD-304', 'HB-050-13-200-304', '1/2-13 x 2 Hex Bolt 304 SS', '2.50'),
      item('QBD-316', 'HB-050-13-200-316', '1/2-13 x 2 Hex Bolt 316 SS', '3.20'),
    ],
    customers: [{ erpCustomerId: 'C-100', name: 'BuyerCo', emailDomains: ['buyerco.test'], isActive: true }],
    chargeItems: [
      { erpItemId: 'QBD-FREIGHT', name: 'Freight' },
      { erpItemId: 'QBD-MISC', name: 'Non-stock' },
    ],
    docs: [],
  };

  const errorOf = (res: request.Response) => (res.body.error ?? res.body) as { code: string; message: string; details?: Record<string, unknown> };
  const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => tenancy.withTenant(TENANT, work);

  let seq = 900;
  /** An approved quote for 100 bolts at 2.00, plus whatever else is given. */
  const approvedQuote = async (over: { freight?: string; extraLine?: { text: string; qty: string; uom: string; price: string } } = {}) => {
    seq += 1;
    const number = `Q-2026-000${seq}`;
    const id = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    await inTenant(async (tx) => {
      await tx.quotation.create({
        data: { id, tenant_id: TENANT, quote_number: number, customer_id: customerId, status: 'approved', current_version: 1 },
      });
      await tx.quoteVersion.create({
        data: {
          id: versionId,
          tenant_id: TENANT,
          quotation_id: id,
          version: 1,
          status: 'approved',
          header: {},
          freight: over.freight ? { mode: 'flat', value: over.freight, label: 'Freight' } : undefined,
          freight_amount: over.freight ?? null,
        },
      });
      const line = { tenant_id: TENANT, version_id: versionId, price_source: 'MANUAL', extended_price: '0' };
      await tx.quoteLine.create({
        data: { ...line, line_no: 1, catalog_item_id: boltId, sku_snapshot: 'HB', description_snapshot: 'Bolt', qty: '100', uom: 'EA', base_qty: '100', unit_price: '2.00' },
      });
      if (over.extraLine) {
        const x = over.extraLine;
        await tx.quoteLine.create({
          data: { ...line, line_no: 2, raw_buyer_text: x.text, description_snapshot: x.text, qty: x.qty, uom: x.uom, base_qty: x.qty, unit_price: x.price },
        });
      }
    });
    return { id, number };
  };

  const write = (quoteId: string, docType = 'ESTIMATE') => api('post', `/v1/quotes/${quoteId}/write`, { docType });
  const logOf = async (quoteId: string) => (await api('get', `/v1/quotes/${quoteId}/writes`).expect(200)).body.items[0];
  const connection = () => inTenant((tx) => tx.erpConnection.findFirstOrThrow({ where: { status: { not: 'disconnected' } } }));

  /** Sends a purchase order email and waits until it has been compared. */
  const receivePo = async (po: string, from: string, body: string) => {
    const known = new Set((await api('get', '/v1/orders').expect(200)).body.items.map((o: { id: string }) => o.id));
    await stack.deliver({ from, subject: `Purchase Order ${po}`, body });
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const { items } = (await api('get', '/v1/orders').expect(200)).body;
      const order = items.find((o: { id: string }) => !known.has(o.id));
      if (order) return order as { id: string; quote_id: string | null; lines: Array<{ id: string; raw_text: string }> };
    }
    throw new Error(`Purchase order ${po} was not processed`);
  };
  type Diff = { id: string; kind: string; severity: string; order_line_id: string | null; resolved_at: string | null; data: { needsChoice?: boolean } | null };
  const openDiffs = async (orderId: string): Promise<Diff[]> =>
    (await api('get', `/v1/orders/${orderId}`).expect(200)).body.differences.filter((d: Diff) => !d.resolved_at);

  beforeAll(async () => {
    stack = await startStack();
    api = stack.api;
    erp = stack.get(ErpService);
    tenancy = stack.get(TenancyService);
  });
  afterAll(() => stack?.close());

  it('refuses to connect an ERP it does not know, or one that does not answer', async () => {
    expect(errorOf(await api('post', '/v1/erp/connect/NETSUITE', { credentials: { token: 'x' } }).expect(400)).message).toContain('Unsupported');
    await api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: {} }).expect(400);
    // A customer's settings must not make the server open an address inside its own network.
    for (const url of ['https://127.0.0.1:5432', 'https://169.254.169.254', 'http://odoo.example', '']) {
      await api('post', '/v1/erp/connect/ODOO', { credentials: { url, database: 'd', login: 'l', apiKey: 'k' } }).expect(400);
    }
    expect(await inTenant((tx) => tx.erpConnection.count())).toBe(0);
    expect((await api('get', '/v1/erp/health').expect(200)).body).toMatchObject({ provider: 'CSV' });

    erp.setBenchState(TENANT, qb);
    qb.online = false;
    await api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: {} }).expect(502);
    expect(await inTenant((tx) => tx.erpConnection.count())).toBe(0);
    qb.online = true;
  });

  it('syncs the catalog with attributes and takes over an item imported from a file', async () => {
    const imported = await inTenant((tx) =>
      tx.catalogItem.create({
        data: {
          tenant_id: TENANT,
          erp_item_id: 'HB-050-13-200-304',
          sku: 'HB-050-13-200-304',
          sku_norm: 'HB05013200304',
          name: 'old name',
          specs: { finish: 'zinc', _src: { finish: 'manual' } },
        },
      }),
    );
    await api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'k', endUserId: 'u' } }).expect(201);
    for (let i = 0; i < 2; i++) {
      const res = await api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'full' }).expect(201);
      expect(res.body.upserted).toBe(2);
    }
    await api('post', '/v1/erp/sync', { entity: 'customers', mode: 'full' }).expect(201);

    const rows = await inTenant((tx) => tx.catalogItem.findMany({ select: { id: true, erp_item_id: true, name: true, specs: true } }));
    expect(rows).toHaveLength(2);
    const bolt = rows.find((r) => r.erp_item_id === 'QBD-304')!;
    expect(bolt.id).toBe(imported.id);
    expect(bolt.name).toBe('1/2-13 x 2 Hex Bolt 304 SS');
    const specs = bolt.specs as Record<string, unknown>;
    expect(specs.finish).toBe('zinc'); // set by a person, so a sync leaves it alone
    expect(Object.keys(specs).filter((k) => k !== '_src' && k !== 'finish').length).toBeGreaterThan(1);

    boltId = bolt.id;
    customerId = await inTenant(async (tx) => (await tx.customer.findFirstOrThrow({ where: { erp_customer_id: 'C-100' } })).id);
  });

  it('writes an estimate once, under a number QuickBooks can hold', async () => {
    const quote = await approvedQuote();
    qb.simulateTimeoutAfterCommit = true;
    const res = await write(quote.id).expect(201);
    expect(res.body).toMatchObject({ status: 'SUCCESS', erp_reference: `Q26000${seq}-1` });
    await write(quote.id).expect(201);
    expect(qb.docs).toHaveLength(1);
    expect(qb.docs[0]!.doc.lines).toEqual([expect.objectContaining({ erpItemId: 'QBD-304', qty: '100', uom: 'EA', unitPrice: '2' })]);
  });

  it('waits its turn when an update is reading from the ERP', async () => {
    const quote = await approvedQuote();
    const redis = stack.get(RedisService).getClient();
    await redis.set(`cd:erp:${TENANT}`, 'an update', 'PX', 1_500);
    expect((await write(quote.id).expect(201)).body.status).toBe('SUCCESS');
  });

  it('drafts a request that arrives during a long update when its turn comes, with the customer’s live prices', async () => {
    const redis = stack.get(RedisService).getClient();
    await redis.set(`cd:erp:${TENANT}`, 'a long update', 'PX', 9_000);
    await stack.deliver({ from: 'pat@buyerco.test', subject: 'RFQ turn', body: 'Please quote:\n100 ea HB-050-13-200-304' });
    let version: { prices_live: boolean } | null | undefined;
    for (let i = 0; i < 100 && !version; i++) {
      await new Promise((r) => setTimeout(r, 250));
      version = await inTenant(async (tx) => {
        const message = await tx.message.findFirst({ where: { subject: 'RFQ turn' } });
        const rfq = message && (await tx.rfq.findFirst({ where: { message_id: message.id } }));
        const quote = rfq && (await tx.quotation.findFirst({ where: { rfq_id: rfq.id } }));
        return quote && tx.quoteVersion.findFirst({ where: { quotation_id: quote.id } });
      });
    }
    expect(version).toMatchObject({ prices_live: true });
  });

  it('keeps an offline ERP as the provider, never falls back to CSV, and recovers', async () => {
    const quote = await approvedQuote();
    const before = qb.docs.length;
    qb.online = false;
    for (let i = 0; i < 2; i++) expect(errorOf(await write(quote.id).expect(502)).code).toBe('ERP_UNAVAILABLE');
    expect(await connection()).toMatchObject({ provider: 'QBD_CONDUCTOR', status: 'offline' });
    expect((await logOf(quote.id)).status).toBe('PENDING');
    expect((await api('get', '/v1/erp/health').expect(200)).body).toMatchObject({ provider: 'QBD_CONDUCTOR', ok: false });
    expect(await erp.fetchLiveSnapshot(TENANT, 'C-100', ['QBD-304'])).toMatchObject({ live: false, items: {} });

    // A sync that cannot read QuickBooks must not make items look deleted
    await api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'full' }).expect(502);
    expect(await inTenant((tx) => tx.catalogItem.count({ where: { is_active: true } }))).toBe(2);

    qb.online = true;
    expect((await api('get', '/v1/erp/health').expect(200)).body).toMatchObject({ provider: 'QBD_CONDUCTOR', ok: true });
    expect((await connection()).status).toBe('connected');
    expect((await write(quote.id).expect(201)).body.status).toBe('SUCCESS');
    expect(qb.docs).toHaveLength(before + 1);
    const snap = await erp.fetchLiveSnapshot(TENANT, 'C-100', ['QBD-304']);
    expect(snap).toMatchObject({ live: true, items: { 'QBD-304': { unitPrice: '2.50' } } });
  });

  it('keeps the prices it has when a refresh gets no answer', async () => {
    const { id } = await approvedQuote();
    await inTenant(async (tx) => {
      await tx.quotation.update({ where: { id }, data: { status: 'draft' } });
      const v = await tx.quoteVersion.update({ where: { tenant_id_quotation_id_version: { tenant_id: TENANT, quotation_id: id, version: 1 } }, data: { status: 'draft' } });
      await tx.quoteLine.updateMany({ where: { version_id: v.id }, data: { price_source: 'CATALOG_BASE' } });
    });
    const price = async () => Number((await api('get', `/v1/quotes/${id}`).expect(200)).body.version.lines[0].unit_price);
    await api('post', `/v1/quotes/${id}/refresh-live`).expect(201);
    expect(await price()).toBe(2.5);
    qb.online = false;
    expect(errorOf(await api('post', `/v1/quotes/${id}/refresh-live`).expect(502)).code).toBe('ERP_UNAVAILABLE');
    qb.online = true;
    expect(await price()).toBe(2.5);
    await api('get', '/v1/erp/health').expect(200);
  });

  it('checks before writing again when QuickBooks saved the document and then dropped out', async () => {
    const quote = await approvedQuote();
    const before = qb.docs.length;
    qb.offlineAfterCommit = true;
    await write(quote.id).expect(502);
    expect(qb.docs).toHaveLength(before + 1);
    expect((await logOf(quote.id)).status).toBe('NEEDS_REVIEW');

    await write(quote.id).expect(502);
    expect((await logOf(quote.id)).status).toBe('NEEDS_REVIEW');

    qb.online = true;
    const res = await write(quote.id).expect(201);
    expect(res.body).toMatchObject({ status: 'SUCCESS', erp_external_id: qb.docs[before]!.externalId });
    expect(qb.docs).toHaveLength(before + 1);
  });

  it('does not claim a change is in the ERP when an earlier attempt had already written the document', async () => {
    const quote = await approvedQuote();
    const before = qb.docs.length;
    qb.offlineAfterCommit = true;
    await write(quote.id).expect(502);
    const sent = (await logOf(quote.id)).request_payload as { lines: Array<{ qty: string }> };

    // Someone corrects the quantity while nobody knows whether the first attempt arrived.
    await inTenant(async (tx) => {
      await tx.quoteVersion.updateMany({ where: { quotation_id: quote.id }, data: { frozen_at: null } });
      const v = await tx.quoteVersion.findFirstOrThrow({ where: { quotation_id: quote.id } });
      await tx.quoteLine.updateMany({ where: { version_id: v.id }, data: { qty: '999' } });
    });
    qb.online = true;
    const res = await write(quote.id).expect(201);
    expect(res.body).toMatchObject({ status: 'SUCCESS', request_payload: { lines: [{ qty: sent.lines[0]!.qty }] } });
    expect(res.body.differences).toEqual([expect.stringMatching(/already in the ERP.*before it was changed/)]);
    expect(qb.docs).toHaveLength(before + 1);
  });

  it('stops when freight or a non-catalog line has no ERP item, and writes both once they are mapped', async () => {
    const quote = await approvedQuote({ freight: '35.00', extraLine: { text: 'Cut to length', qty: '3', uom: 'FT', price: '4.00' } });
    const before = qb.docs.length;
    const { message } = errorOf(await write(quote.id).expect(400));
    expect(message).toContain('Cut to length');
    expect(message).toContain('Freight of $35.00');
    expect(qb.docs).toHaveLength(before);

    expect((await api('get', '/v1/erp/charge-mapping').expect(200)).body.candidates).toHaveLength(2);
    await api('post', '/v1/erp/charge-mapping', { freightItemId: 'NOPE' }).expect(400);
    await api('post', '/v1/erp/charge-mapping', { freightItemId: 'QBD-FREIGHT', miscItemId: 'QBD-MISC' }).expect(201);

    await write(quote.id).expect(201);
    const { doc } = qb.docs[before]!;
    expect(doc.freight).toEqual({ erpItemId: 'QBD-FREIGHT', amount: '35.00' });
    expect(doc.lines[1]).toMatchObject({ erpItemId: 'QBD-MISC', qty: '3', unitPrice: '4', description: 'Cut to length (priced per FT)' });
  });

  it('writes what each PO ordered, and gives two POs on one quote a sales order each', async () => {
    const quote = await approvedQuote();
    const before = qb.docs.length;
    const written = [];
    for (const [po, qty] of [['PO-1', '10'], ['PO-2', '25']] as const) {
      const order = await receivePo(po, 'buyer@buyerco.test', `Against ${quote.number}\n${qty} ea 1/2-13 x 2 304 SS hex bolt`);
      expect(order.quote_id).toBe(quote.id);
      // The text parser reads the first sentence as a line too. It has no item, so a person removes it.
      const stray = order.lines.find((l) => l.raw_text.startsWith('Against'))!;
      for (const d of await openDiffs(order.id)) {
        const resolution = d.order_line_id === stray.id ? 'remove_line' : 'accept_po';
        await api('post', `/v1/orders/${order.id}/resolve`, { diffId: d.id, resolution }).expect(201);
      }
      await api('post', `/v1/orders/${order.id}/approve`).expect(201);
      expect((await api('post', `/v1/orders/${order.id}/write`).expect(201)).body.status).toBe('SUCCESS');
      await api('post', `/v1/orders/${order.id}/write`).expect(409);
      await api('post', `/v1/orders/${order.id}/approve`).expect(409);
      written.push(qty);
    }
    const docs = qb.docs.slice(before);
    expect(docs.map((d) => d.doc.lines.length)).toEqual([1, 1]);
    expect(docs.map((d) => [d.docType, d.doc.lines[0]!.qty, d.doc.lines[0]!.unitPrice])).toEqual(written.map((q) => ['SALES_ORDER', q, '2']));
    expect(new Set(docs.map((d) => d.reference)).size).toBe(2);
    await write(quote.id, 'SALES_ORDER').expect(409);
  });

  it('takes an unlinked PO with an uncertain item to a sales order, one decision at a time', async () => {
    const quote = await approvedQuote();
    const order = await receivePo('PO-7001', 'someone@unknown.test', 'Please ship\n10 ea 1/2-13 x 2 304 SS hex bolt');
    expect(order.quote_id).toBeNull();
    const url = `/v1/orders/${order.id}`;

    // As when the matcher is not sure of the item, and the buyer wrote a lower price than quoted
    await inTenant(async (tx) => {
      await tx.orderDifference.deleteMany({ where: { order_id: order.id } });
      await tx.inboundOrderLine.update({ where: { id: order.lines[0]!.id }, data: { catalog_item_id: null, unit_price: '1.75' } });
      await tx.inboundOrder.update({ where: { id: order.id }, data: { status: 'approved' } });
    });
    expect(errorOf(await api('post', `${url}/write`).expect(400)).details).toMatchObject({ reason: 'ORDER_NOT_LINKED' });

    expect((await api('post', `${url}/link`, { quotationId: quote.id }).expect(201)).body.status).toBe('pending_review');
    const choice = (await openDiffs(order.id)).find((d) => d.data?.needsChoice)!;
    expect(choice).toMatchObject({ kind: 'NEW_LINE', severity: 'critical' });
    await api('post', `${url}/approve`).expect(400);
    await api('post', `${url}/resolve`, { diffId: choice.id, resolution: 'accept_po' }).expect(400);
    await api('post', `${url}/resolve`, { diffId: choice.id, catalogItemId: boltId }).expect(201);

    const diffs = await openDiffs(order.id);
    expect(diffs.map((d) => d.kind).sort()).toEqual(['PRICE_BELOW_QUOTE', 'QTY_CHANGED']);
    for (const d of diffs) await api('post', `${url}/resolve`, { diffId: d.id, resolution: 'accept_po' }).expect(201);
    await api('post', `${url}/approve`).expect(201);

    const before = qb.docs.length;
    const res = await api('post', `${url}/write`).expect(201);
    expect(res.body).toMatchObject({ status: 'SUCCESS', target_doc_type: 'SALES_ORDER', quotation_id: quote.id });
    expect(qb.docs.slice(before).map((d) => d.doc.lines)).toEqual([
      [expect.objectContaining({ erpItemId: 'QBD-304', qty: '10', uom: 'EA', unitPrice: '1.75' })],
    ]);
  });

  it('holds an order as it is while it is written to the ERP', async () => {
    const quote = await approvedQuote();
    const order = await receivePo('PO-8001', 'buyer@buyerco.test', `Against ${quote.number}\n10 ea 1/2-13 x 2 304 SS hex bolt`);
    const url = `/v1/orders/${order.id}`;
    const stray = order.lines.find((l) => l.raw_text.startsWith('Against'))!;
    const line = order.lines.find((l) => l.id !== stray.id)!;
    const settle = async () => {
      for (const d of await openDiffs(order.id)) {
        await api('post', `${url}/resolve`, { diffId: d.id, resolution: d.order_line_id === stray.id ? 'remove_line' : 'accept_po' }).expect(201);
      }
      await api('post', `${url}/approve`).expect(201);
    };
    await settle();
    const before = qb.docs.length;

    const real = (erp as unknown as { getConnector(p: string, t?: string): ErpConnector }).getConnector.bind(erp);
    let started!: () => void;
    let go!: () => void;
    const writing = new Promise<void>((r) => (started = r));
    const gate = new Promise<void>((r) => (go = r));
    let lost = true;
    const spy = vi.spyOn(erp as unknown as { getConnector(p: string, t?: string): ErpConnector }, 'getConnector').mockImplementation((p, t) => {
      const c = real(p, t);
      const write = c.write.bind(c);
      c.write = async (...args) => {
        if (lost) throw new ErpConnectorError('USER_FIXABLE', 'REFUSED', 'The period is closed');
        started();
        await gate;
        return write(...args);
      };
      return c;
    });
    try {
      // One that the ERP refused can be changed, as it was never written.
      await api('post', `${url}/write`).expect(400);
      await api('patch', `${url}/lines/${line.id}`, { qty: '12' }).expect(200);
      await settle();

      lost = false;
      const write = api('post', `${url}/write`).then((r) => r);
      await writing;
      for (const res of [
        await api('patch', `${url}/lines/${line.id}`, { qty: '50' }),
        await api('post', `${url}/link`, { quotationId: quote.id }),
        await api('post', `${url}/cancel`),
      ]) {
        expect(res.status).toBe(409);
      }
      go();
      expect((await write).body.status).toBe('SUCCESS');
    } finally {
      go();
      spy.mockRestore();
    }
    expect(qb.docs.slice(before).map((d) => d.doc.lines[0]!.qty)).toEqual(['12']);
    expect((await api('get', url).expect(200)).body.status).toBe('written');
    expect(await inTenant((tx) => tx.erpWritebackLog.count({ where: { writing_until: { not: null } } }))).toBe(0);
  });

  it('exports instead of claiming a write when no ERP is connected', async () => {
    const quote = await approvedQuote({ freight: '35.00' });
    const live = await connection();
    await inTenant((tx) => tx.erpConnection.updateMany({ data: { status: 'disconnected' } }));
    const before = qb.docs.length;
    const res = await write(quote.id).expect(201);
    expect(res.body).toMatchObject({ status: 'EXPORTED', mode: 'csv_export', erp_external_id: null });
    expect(res.body.csv).toContain('35.00');
    expect(await logOf(quote.id)).toMatchObject({ status: 'EXPORTED', erp_external_id: null });
    expect(qb.docs).toHaveLength(before);
    expect((await erp.fetchLiveSnapshot(TENANT, 'C-100', ['QBD-304'])).live).toBe(false);

    // Having been exported does not stop a later ERP connection from writing it.
    await inTenant((tx) => tx.erpConnection.update({ where: { id: live.id }, data: { status: live.status } }));
    const later = await write(quote.id).expect(201);
    expect(later.body).toMatchObject({ status: 'SUCCESS' });
    expect(qb.docs).toHaveLength(before + 1);
  });

  it('says the ERP has a draft when a sales order was saved but not finished', async () => {
    const quote = await approvedQuote();
    const real = (erp as unknown as { getConnector(p: string, t?: string): ErpConnector }).getConnector.bind(erp);
    let drafted = false;
    const spy = vi.spyOn(erp as unknown as { getConnector(p: string, t?: string): ErpConnector }, 'getConnector').mockImplementation((p, t) => {
      const c = real(p, t);
      c.findByReference = async () => (drafted ? { erpExternalId: '12', erpReference: 'S00012', unfinished: true } : null);
      c.write = async () => {
        drafted = true;
        throw new ErpConnectorError('USER_FIXABLE', 'REFUSED', 'Saved as draft S00012 but not confirmed: the customer is blocked', { maybeCommitted: true });
      };
      c.dryRun = async () => (drafted ? { ok: false, errors: [{ code: 'X', message: 'The item is not for sale' }] } : { ok: true, errors: [] });
      return c;
    });
    try {
      const first = errorOf(await write(quote.id, 'SALES_ORDER').expect(400));
      expect(first.message).toContain('draft S00012');
      expect(first.message).not.toContain('Nothing was written');
      expect((await logOf(quote.id)).status).toBe('NEEDS_REVIEW');

      // A later attempt that is stopped before writing does not make the draft go away.
      const second = errorOf(await write(quote.id, 'SALES_ORDER').expect(400));
      expect(second.message).toContain('S00012');
      expect(second.message).toContain('not for sale');
      expect(second.message).not.toContain('Nothing was written');
      expect((await logOf(quote.id)).status).toBe('NEEDS_REVIEW');
    } finally {
      spy.mockRestore();
    }
  });

  it('gives a history to the item that is sold, not to an archived one with the same number', async () => {
    const sku = 'HB-050-13-200-304';
    const sync = () => api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'full' }).expect(201);
    const row = (erp_item_id: string) => inTenant((tx) => tx.catalogItem.findFirst({ where: { erp_item_id } }));
    const others = qb.items.filter((i) => i.sku !== sku);

    qb.items = [...others, { ...item('NEW-1', sku, 'Archived bolt', '1'), isActive: false }, { ...item('NEW-2', sku, 'Bolt', '2'), fullName: `${sku} (2)` }];
    await sync();
    expect(await row('NEW-2')).toMatchObject({ id: boltId, sku, is_active: true });
    expect(await row('NEW-1')).toMatchObject({ is_active: false });

    // Two that are both sold: nobody can say which one the history belongs to.
    qb.items = [...others, item('NEW-3', sku, 'Bolt A', '1'), item('NEW-4', sku, 'Bolt B', '2')];
    await sync();
    expect((await row('NEW-3'))!.id).not.toBe(boltId);
    expect((await row('NEW-4'))!.id).not.toBe(boltId);
    qb.items = [...others, item('NEW-2', sku, 'Bolt', '2.50')];
    await sync();
  });

  it('starts from nothing when it is connected again, and drops what belonged to another company file', async () => {
    const connect = (endUserId: string) => api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'k', endUserId } }).expect(201);
    const levels = () => inTenant((tx) => tx.customerPriceRule.count({ where: { source: 'ERP_IMPORT' } }));
    const firstMode = async () => {
      await api('post', '/v1/erp/sync', { entity: 'customers', mode: 'delta' }).expect(201);
      return inTenant(async (tx) => (await tx.syncRun.findFirstOrThrow({ where: { entity: 'customers' }, orderBy: { started_at: 'desc' } })).mode);
    };
    vi.spyOn(erp, 'syncSoon').mockResolvedValue();
    const addLevel = () =>
      inTenant((tx) =>
        tx.customerPriceRule.create({
          data: { tenant_id: TENANT, rule_type: 'PRICE_LEVEL', rule_payload: { priceLevel: 'Trade', percent: '-10' }, priority: 1, source: 'ERP_IMPORT' },
        }),
      );
    await inTenant(async (tx) => {
      await tx.syncCursor.deleteMany({ where: { entity: 'customers' } });
      const conn = await tx.erpConnection.findFirstOrThrow({ where: { status: { not: 'disconnected' } } });
      await tx.syncCursor.create({ data: { tenant_id: TENANT, connection_id: conn.id, entity: 'customers', cursor: '2099-01-01T00:00:00.000Z', last_success_at: new Date() } });
      await tx.erpConnection.update({ where: { id: conn.id }, data: { external_ids: { freightItemId: 'QBD-FREIGHT' }, check_report: { months: [] } } });
    });
    await addLevel();

    await connect('u');
    expect(await firstMode()).toBe('full');
    expect((await connection()).external_ids).toMatchObject({ freightItemId: 'QBD-FREIGHT' });
    expect(await levels()).toBe(1);
    expect((await connection()).check_report).not.toBeNull();

    await connect('another-file');
    // Totals of other books would be compared with the wrong reports.
    expect((await connection()).check_report).toBeNull();
    expect((await connection()).external_ids).toEqual({});
    expect(await levels()).toBe(0);
    vi.restoreAllMocks();
  });

  it('does not keep what it was reading when the connection was changed meanwhile', async () => {
    const real = (erp as unknown as { getConnector(p: string, t?: string): ErpConnector }).getConnector.bind(erp);
    vi.spyOn(erp, 'syncSoon').mockResolvedValue();
    const spy = vi.spyOn(erp as unknown as { getConnector(p: string, t?: string): ErpConnector }, 'getConnector').mockImplementation((p, t) => {
      const c = real(p, t);
      c.syncCustomers = async function* () {
        await api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'k', endUserId: 'third-file' } }).expect(201);
        yield { customers: [{ erpCustomerId: 'OTHER-1', name: 'From the other file', emailDomains: [], isActive: true }], nextCursor: 'x', isFullSync: true };
      };
      return c;
    });
    await api('post', '/v1/erp/sync', { entity: 'customers', mode: 'full' }).expect(409);
    spy.mockRestore();
    expect(await inTenant((tx) => tx.customer.count({ where: { erp_customer_id: 'OTHER-1' } }))).toBe(0);
    expect(await inTenant((tx) => tx.syncCursor.count({ where: { entity: 'customers' } }))).toBe(0);
    vi.restoreAllMocks();
  });
});
