import { dummyDistributor, expectedPrice, untidy } from '@cd/eval';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { close, distributorFlow, print } from './distributor-flow.js';
import { type Stack, startStack } from './harness.js';
import { PretendQuickBooks, withoutQuantities } from './quickbooks-server.js';

/**
 * The made-up distributor after years of use by many hands: old items still in the list, one product under two
 * numbers, names cut off or misspelled, no price, stock below zero, customers entered twice.
 */
const d = untidy(withoutQuantities(dummyDistributor({ requests: 60 })));

describe('a distributor whose records are untidy', () => {
  const quickbooks = new PretendQuickBooks(d);
  let stack: Stack;
  let flow: ReturnType<typeof distributorFlow>;
  let quotes: any[] = [];

  beforeAll(async () => {
    quickbooks.install();
    stack = await startStack();
    flow = distributorFlow(stack, d);
    await stack.api('post', '/v1/erp/connect/QBD_CONDUCTOR', { credentials: { conductorApiKey: 'sk_made_up', endUserId: 'end_usr_made_up' } }).expect(201);
    await flow.until('the first sync', async () => (await flow.inTenant((tx) => tx.syncRun.count({ where: { status: { in: ['success', 'failed'] } } }))) >= 3);
  }, 200_000);
  afterAll(async () => {
    await stack?.close();
    quickbooks.uninstall();
  });

  it('reads all of it', async () => {
    expect((await flow.inTenant((tx) => tx.syncRun.findMany())).map((r: any) => r.status)).toEqual(['success', 'success', 'success']);
    const rows = await flow.inTenant((tx) => tx.catalogItem.findMany({ select: { sku: true } }));
    const skus = new Set(rows.map((r: any) => r.sku));
    expect(d.items.filter((i) => !skus.has(i.sku)).map((i) => i.sku)).toEqual([]);
  });

  it('asks more often, and never puts in a wrong item, price or customer', async () => {
    quotes = await flow.quotesFor(d.requests, 'untidy');
    const count: Record<string, { right: number; asked: number }> = {};
    const wrong: unknown[] = [];
    for (const [k, r] of d.requests.entries()) {
      const { quotation, version } = quotes[k];
      const row = quotation.customer_id && (await flow.inTenant((tx) => tx.customer.findUnique({ where: { id: quotation.customer_id } })));
      const customer = flow.customerOf.get(r.customer)!;
      if (d.twice.has(r.customer) ? row : row?.name !== customer.name) wrong.push({ customer: customer.name, got: row?.name ?? null });
      for (const [i, asked] of r.lines.entries()) {
        const l = version.lines[i];
        const got: string | null = l.catalog_item_id ? l.sku_snapshot : null;
        const mess = asked.sku ? d.mess.get(asked.sku) : undefined;
        const kind = (count[mess?.kind ?? 'left open by the buyer'] ??= { right: 0, asked: 0 });
        const same = [asked.sku, mess?.kind === 'padded number' && asked.sku?.toLowerCase(), mess?.kind === 'two numbers' && mess.twin];
        if (!got) kind.asked++;
        else if (!same.includes(got)) wrong.push({ asked, got, name: flow.itemOf.get(got)?.name, mess });
        else {
          kind.right++;
          if (!row) continue;
          const own = expectedPrice(d, customer, flow.itemOf.get(got)!, asked.qty * asked.holds) * asked.qty * asked.holds;
          if (mess?.kind !== 'padded number' && !close(Number(l.unit_price) * Number(l.qty), own, 0.005 + 1e-4 * asked.qty)) wrong.push({ asked, got, price: l.unit_price, qty: l.qty, uom: l.uom, own, mess });
        }
      }
    }
    print(count);
    if (wrong.length) print({ n: wrong.length, wrong: wrong.slice(0, 15) });
    expect(wrong).toEqual([]);
  }, 200_000);

  it('does not let a line without a price go out', async () => {
    const free = quotes.filter((q) => q.version.lines.some((l: any) => l.catalog_item_id && Number(l.unit_price) === 0));
    expect(free.length).toBeGreaterThan(5);
    for (const { quotation } of free) {
      const { version } = await flow.quoteOf(quotation.id);
      await stack.api('post', `/v1/quotes/${quotation.id}/submit`, { rowVersion: version.row_version }).expect((res) => expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400));
    }
  });
});
