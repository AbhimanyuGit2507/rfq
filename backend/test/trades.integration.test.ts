import { type SupplierLine, tradeSupplier } from '@cd/eval';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { distributorFlow, print } from './distributor-flow.js';
import { type Stack, startStack } from './harness.js';

/**
 * A pipe supplier and an electrical supplier through the whole platform: catalog file, email, search, rules, draft.
 * The same lines are tried against every item in trade-suppliers.test.ts; here a line only sees what the search finds.
 */
describe.each(['pvf', 'electrical'] as const)('a made-up %s supplier', (trade) => {
  const { items, lines } = tradeSupplier(trade, 240);
  const drafted: Array<SupplierLine & { got: string | null; price: string | null; quoted: string | null }> = [];
  let s: Stack;

  beforeAll(async () => {
    s = await startStack();
    await s.api('patch', '/v1/settings', { verticalPack: trade }).expect(200);
    const quoted = (v: string) => `"${v.replaceAll('"', '""')}"`;
    await s.importCatalog(['Item Number,Description,U/M,Price,Cost', ...items.map((i) => [i.sku, quoted(i.name), i.unit, i.listPrice, (Number(i.listPrice) * 0.6).toFixed(4)].join(','))].join('\n'));
    await s.addCustomer({ erpId: 'T-1', name: 'Lakeside Mechanical', domain: 'lakeside.test' });

    const flow = distributorFlow(s, { items: [], customers: [], requests: [], priceLists: {} } as never);
    const mails = Array.from({ length: Math.ceil(lines.length / 12) }, (_, i) => lines.slice(i * 12, i * 12 + 12));
    const quotes = await flow.quotesFor(mails.map((m) => ({ from: 'Buyer <buyer@lakeside.test>', lines: m.map((l) => ({ qty: l.qty, unit: 'ea', text: l.text })) })), trade);
    for (const [i, mail] of mails.entries()) {
      expect(quotes[i].version.lines).toHaveLength(mail.length);
      for (const [k, line] of mail.entries()) {
        const row = quotes[i].version.lines[k];
        drafted.push({ ...line, got: row?.catalog_item_id ? row.sku_snapshot : null, price: row?.unit_price ?? null, quoted: row?.qty ?? null });
      }
    }
  }, 240_000);
  afterAll(() => s?.close());

  it('never gets a wrong item, or one for a line that leaves something open', () => {
    expect(drafted.filter((l) => l.got !== null && l.got !== l.sku).map((l) => [l.text, l.got, l.sku])).toEqual([]);
  });

  it('gets every clear line drafted, with its quantity and price', () => {
    const clear = drafted.filter((l) => l.kind === 'clear');
    const right = clear.filter((l) => l.got === l.sku);
    print({ trade, clear: clear.length, drafted: right.length, left: clear.filter((l) => !l.got).slice(0, 5).map((l) => l.text) });
    // The pages for the two trades say so: 240 lines, 144 of them clear, all of those filled in.
    expect([drafted.length, clear.length, right.length]).toEqual([240, 144, 144]);
    const priceOf = new Map(items.map((i) => [i.sku, Number(i.listPrice)]));
    expect(right.filter((l) => Number(l.quoted) !== l.qty || Math.abs(Number(l.price) - priceOf.get(l.sku!)!) > 0.005)).toEqual([]);
  });
});
