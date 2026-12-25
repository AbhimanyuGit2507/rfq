import fs from 'node:fs';
import { type Distributor, type DistributorItem, expectedPrice } from '@cd/eval';
import { expect } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT } from './harness.js';

export const print = (value: unknown) => fs.writeSync(1, `${JSON.stringify(value)}\n`);
export const close = (a: unknown, b: unknown, within = 1e-6) => Math.abs(Number(a) - Number(b)) <= within;

/** A quote that was approved, and which request it answers. */
export interface Approved {
  id: string;
  total: number;
  request: number;
}

/** The steps from email to approved quote that every ERP's distributor test takes, each held against what is known. */
export function distributorFlow(stack: Stack, d: Distributor) {
  const itemOf = new Map(d.items.map((i) => [i.sku, i]));
  const customerOf = new Map(d.customers.map((c) => [c.number, c]));
  const inTenant = (fn: Parameters<TenancyService['withTenant']>[1]): Promise<any> => stack.get<TenancyService>(TenancyService).withTenant(TENANT, fn);
  const until = async (what: string, ready: () => Promise<boolean>, seconds = 100) => {
    for (let i = 0; i < seconds * 5; i++) {
      if (await ready()) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`Waited too long for ${what}`);
  };
  const quoteOf = async (id: string) => (await stack.api('get', `/v1/quotes/${id}`).expect(200)).body;

  /** Sends all of these emails at once and gives back the drafted quotes in the same order. */
  async function quotesFor(requests: Array<{ from: string; lines: Array<{ qty: number; unit: string; text: string }> }>, tag: string) {
    await Promise.all(
      requests.map((r, i) =>
        stack.deliver({ from: r.from, subject: `RFQ ${tag}-${i}`, body: `Please quote\n${r.lines.map((l) => `${l.qty} ${l.unit} ${l.text}`).join('\n')}\n` }),
      ),
    );
    const find = () => inTenant((tx) => tx.rfq.findMany({ where: { message: { subject: { startsWith: `RFQ ${tag}-` } } }, include: { message: { select: { subject: true } } } }));
    await until(`${requests.length} drafts`, async () => (await find()).filter((r: any) => r.drafted_at || r.status === 'failed').length === requests.length);
    const rfqs = await find();
    return Promise.all(
      requests.map(async (_, i) => {
        const rfq = rfqs.find((r: any) => r.message.subject === `RFQ ${tag}-${i}`);
        const quote = await inTenant((tx) => tx.quotation.findFirstOrThrow({ where: { rfq_id: rfq.id } }));
        return quoteOf(quote.id);
      }),
    );
  }

  /** Waits for the first update after connecting and compares every item and customer with the company. */
  async function checkFirstSync(entities: string[], stockOf: (i: DistributorItem) => number | null = (i) => i.stock) {
    const from = Date.now();
    await until('the first sync', async () => (await inTenant((tx) => tx.syncRun.count({ where: { status: { in: ['success', 'failed'] } } }))) >= entities.length);
    print({ firstSyncSeconds: Math.round((Date.now() - from) / 1000) });
    expect((await inTenant((tx) => tx.syncRun.findMany())).map((r: any) => [r.entity, r.status]).sort()).toEqual(entities.map((e) => [e, 'success']));

    const rows = new Map<string, any>((await inTenant((tx) => tx.catalogItem.findMany())).map((r: any) => [r.sku, r]));
    const unlike = d.items.filter((i) => {
      const r = rows.get(i.sku);
      const units = (r?.uom_conversions ?? []) as Array<{ uom: string; factor: string }>;
      const stock = stockOf(i);
      return !(
        r && r.name === i.name && close(r.list_price, i.listPrice) && close(r.standard_cost, i.cost) && r.is_active === i.active &&
        (stock === null ? r.qty_available_cache === null : close(r.qty_available_cache, stock)) &&
        r.base_uom === { Each: 'EA', Foot: 'FT', Pair: 'PR' }[i.unit] &&
        (!i.pack || units.some((u) => u.uom === { Box: 'BX', Roll: 'RL', Dozen: 'DZ' }[i.pack!.name] && Number(u.factor) === i.pack!.holds))
      );
    });
    expect(unlike.slice(0, 3).map((i) => ({ i, r: rows.get(i.sku) }))).toEqual([]);

    const customers = new Map<string, any>((await inTenant((tx) => tx.customer.findMany())).map((c: any) => [c.name, c]));
    expect(d.customers.filter((c) => customers.get(c.name)?.is_active !== c.active).map((c) => c.name)).toEqual([]);
    expect(customers.size).toBe(d.customers.length);
    expect(d.customers.filter((c) => !customers.get(c.name).email_domains.includes(c.contacts[0]!.email.split('@')[1]))).toEqual([]);
  }

  /** Every request becomes a draft for the right customer with the right items and that customer's prices. */
  async function draftAll() {
    const from = Date.now();
    const quotes = await quotesFor(d.requests, 'all');
    const count = { filledRight: 0, filledWrong: 0, leftOpenAlthoughClear: 0, leftOpenRightly: 0, filledAlthoughOpen: 0 };
    const wrong: unknown[] = [];
    for (const [k, r] of d.requests.entries()) {
      const { quotation, version } = quotes[k];
      const customer = customerOf.get(r.customer)!;
      const row = quotation.customer_id && (await inTenant((tx) => tx.customer.findUnique({ where: { id: quotation.customer_id } })));
      if (row?.name !== customer.name) wrong.push({ customer: customer.name, got: row?.name });
      expect(version.lines).toHaveLength(r.lines.length);
      for (const [i, asked] of r.lines.entries()) {
        const l = version.lines[i];
        const got = l.catalog_item_id ? l.sku_snapshot : null;
        if (!got) count[asked.sku ? 'leftOpenAlthoughClear' : 'leftOpenRightly']++;
        else count[!asked.sku ? 'filledAlthoughOpen' : got === asked.sku ? 'filledRight' : 'filledWrong']++;
        if (got && got !== asked.sku) wrong.push({ asked, got });
        if (!got) continue;
        const item = itemOf.get(got)!;
        const each = expectedPrice(d, customer, item, asked.qty * asked.holds);
        const own = Number(l.qty) * Number(l.unit_factor ?? l.conversion_factor ?? 1);
        if (!close(own, asked.qty * asked.holds)) wrong.push({ asked, qty: l.qty, uom: l.uom, own });
        else if (!close(Number(l.unit_price) * Number(l.qty), each * asked.qty * asked.holds, 0.005 + 1e-4 * asked.qty)) {
          wrong.push({ asked, list: customer.priceList, listPrice: item.listPrice, expected: each * asked.holds, got: l.unit_price, uom: l.uom, source: l.price_source });
        }
      }
    }
    print({ requests: d.requests.length, seconds: Math.round((Date.now() - from) / 1000), ...count });
    if (wrong.length) print({ n: wrong.length, wrong: wrong.slice(0, 12), line: quotes[0].version.lines[0] });
    expect(wrong).toEqual([]);
    return quotes;
  }

  /** A person takes the lines that were left open, the item that was meant or no quote for that line, and approves. */
  async function finishAll(quotes: any[]): Promise<Approved[]> {
    for (const [k, r] of d.requests.entries()) {
      const id = quotes[k].quotation.id;
      for (const [i, asked] of r.lines.entries()) {
        const l = quotes[k].version.lines[i];
        if (l.catalog_item_id) continue;
        const { version } = await quoteOf(id);
        const item = asked.sku && (await inTenant((tx) => tx.catalogItem.findFirst({ where: { sku: asked.sku! } })));
        if (item) await stack.api('post', `/v1/quotes/${id}/lines/${l.id}/swap`, { rowVersion: version.row_version, catalogItemId: item.id }).expect(201);
        else await stack.api('delete', `/v1/quotes/${id}/lines/${l.id}`, { rowVersion: version.row_version }).expect(200);
      }
    }
    const approved: Approved[] = [];
    const refused: unknown[] = [];
    const states: Record<string, number> = {};
    for (const [k, { quotation }] of quotes.entries()) {
      const open = await quoteOf(quotation.id);
      if (open.version.lines.length === 0) continue;
      const res = await stack.api('post', `/v1/quotes/${quotation.id}/submit`, { rowVersion: open.version.row_version });
      if (res.status !== 201) {
        refused.push({ error: res.body.error, exceptions: open.version.exceptions?.filter((e: any) => e.severity === 'critical').map((e: any) => e.message) });
        continue;
      }
      states[res.body.quotation.status] = (states[res.body.quotation.status] ?? 0) + 1;
      if (res.body.quotation.status === 'awaiting_approval') {
        const v = res.body.version;
        await stack.api('post', `/v1/quotes/${quotation.id}/approve`, { version: v.version, rowVersion: v.row_version }).expect(201);
      }
      approved.push({ id: quotation.id, total: Number(res.body.version.total), request: k });
    }
    print({ states, refused: refused.length, first: refused.slice(0, 6) });
    expect(refused).toEqual([]);
    return approved;
  }

  return { itemOf, customerOf, inTenant, until, quoteOf, quotesFor, checkFirstSync, draftAll, finishAll };
}
