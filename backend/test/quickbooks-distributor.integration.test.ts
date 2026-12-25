import fs from 'node:fs';
import { dummyDistributor } from '@cd/eval';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Approved, close, distributorFlow, print } from './distributor-flow.js';
import { type Stack, startStack } from './harness.js';
import { PretendQuickBooks, withoutQuantities } from './quickbooks-server.js';

/**
 * The same made-up distributor as in odoo-distributor.integration.test.ts, in a stand-in for QuickBooks that keeps to
 * the rules Conductor publishes. CONDUCTOR_LOG=<file> saves every request and answer, to check against its specification.
 */
const d = withoutQuantities(dummyDistributor({ requests: 60 }));

describe('a whole distributor in QuickBooks', () => {
  const quickbooks = new PretendQuickBooks(d);
  let stack: Stack;
  let flow: ReturnType<typeof distributorFlow>;
  let approved: Approved[] = [];
  const quoted = async (id: string) => (await flow.quoteOf(id)).version;
  const itemIn = (id: string) => Object.values(quickbooks.lists).flat().find((r) => r.id === id);

  beforeAll(async () => {
    quickbooks.install();
    stack = await startStack();
    flow = distributorFlow(stack, d);
  }, 120_000);
  afterAll(async () => {
    await stack?.close();
    quickbooks.uninstall();
    if (process.env.CONDUCTOR_LOG) fs.writeFileSync(process.env.CONDUCTOR_LOG, JSON.stringify(quickbooks.log));
  });

  it('reads every item, customer and price level by itself after connecting', async () => {
    await stack.api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'sk_made_up', endUserId: 'end_usr_made_up' } }).expect(201);
    await flow.checkFirstSync(['catalog', 'customers', 'price_rules'], PretendQuickBooks.stockOf);
  }, 120_000);

  it('drafts every request for the right customer, with the right items and that customer’s prices', async () => {
    approved = await flow.finishAll(await flow.draftAll());
  }, 300_000);

  it('writes each quote once, line by line and to the cent', async () => {
    const unlike: unknown[] = [];
    for (const [k, a] of approved.entries()) {
      if (k % 10 === 3) quickbooks.loseNextAnswer = true;
      const first = await stack.api('post', `/v1/quotes/${a.id}/write`, { docType: 'ESTIMATE' });
      if (first.status !== 201) {
        unlike.push({ error: first.body.error });
        continue;
      }
      await stack.api('post', `/v1/quotes/${a.id}/write`, { docType: 'ESTIMATE' }).expect(201);
      const log = await flow.inTenant((tx) => tx.erpWritebackLog.findUniqueOrThrow({ where: { id: first.body.id } }));
      const saved = quickbooks.documents.estimates.filter((e) => e.refNumber === log.request_payload.reference);
      const version = await quoted(a.id);
      const customer = flow.customerOf.get(d.requests[a.request]!.customer)!;
      if (saved.length !== 1 || itemIn(saved[0]!.customer.id)?.name !== customer.name) unlike.push({ reference: log.request_payload.reference, saved: saved.length });
      version.lines.forEach((l: any, i: number) => {
        const e = saved[0]?.lines[i];
        const factor = Number(l.base_qty) / Number(l.qty);
        const set = itemIn(itemIn(e?.item.id)?.unitOfMeasureSet?.id);
        const holds = set?.baseUnit.name === e?.unitOfMeasure ? 1 : Number(set?.relatedUnits.find((u: any) => u.name === e?.unitOfMeasure)?.conversionRatio);
        if (itemIn(e?.item.id)?.name !== l.sku_snapshot || !close(e.quantity, l.qty) || !close(holds, factor) || !close(e.amount, l.extended_price)) {
          unlike.push({ sku: l.sku_snapshot, quoted: [l.qty, l.uom, l.unit_price, l.extended_price], saved: e });
        }
      });
      if (!close(saved[0]?.subtotal, a.total)) unlike.push({ total: a.total, saved: saved[0]?.subtotal });
    }
    print({ written: approved.length, unlike: unlike.length, first: unlike.slice(0, 6) });
    expect(unlike).toEqual([]);
    expect(quickbooks.documents.estimates).toHaveLength(approved.length);
  }, 300_000);

  it('turns an accepted quote into one sales order, also when the connection breaks half way', async () => {
    const accepted = approved.slice(0, 12);
    for (const [k, a] of accepted.entries()) {
      await stack.api('post', `/v1/quotes/${a.id}/mark-sent`).expect(201);
      const { token } = (await stack.api('post', `/v1/quotes/${a.id}/buyer-link`).expect(201)).body;
      await request(stack.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Pat', poNumber: `PO-${k}` }).expect(201);
      const order = (await stack.api('get', '/v1/orders').expect(200)).body.items.find((o: any) => o.quote_id === a.id);
      await stack.api('post', `/v1/orders/${order.id}/approve`).expect(201);
      if (k % 4 === 1) quickbooks.loseNextAnswer = true;
      if (k % 4 === 2) quickbooks.down = true;
      const wasDown = quickbooks.down;
      const first = await stack.api('post', `/v1/orders/${order.id}/write`);
      quickbooks.down = false;
      if (wasDown) expect(first.status).toBe(502);
      else expect(first.body).toMatchObject({ status: 'SUCCESS' });
      await stack.api('post', `/v1/orders/${order.id}/write`).expect(wasDown ? 201 : 409);
      const saved = quickbooks.documents['sales-orders'].filter((o) => o.purchaseOrderNumber === `PO-${k}`);
      expect(saved).toHaveLength(1);
      expect(Number(saved[0]!.subtotal)).toBeCloseTo(a.total, 2);
    }
    expect(quickbooks.documents['sales-orders']).toHaveLength(accepted.length);
  }, 200_000);

  it('never asks QuickBooks two things at once', () => {
    expect(quickbooks.mostAtOnce).toBe(1);
  });
});
