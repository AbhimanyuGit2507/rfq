import { dummyDistributor } from '@cd/eval';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

/** The matching half of odoo-distributor.integration.test.ts, which needs no ERP and so runs every time. */
const d = dummyDistributor({ requests: 60 });
const csv = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(
    [
      'sku,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
      ...d.items.filter((i) => i.active).map((i) => {
        const base = { Each: 'EA', Foot: 'FT', Pair: 'PR' }[i.unit as string];
        const pack = i.pack && { Box: 'BX', Roll: 'RL', Dozen: 'DZ' }[i.pack.name as string];
        return [i.sku, i.name, i.category, base, pack, i.pack?.holds, i.listPrice, i.cost].map(csv).join(',');
      }),
    ].join('\n'),
  );
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
}, 120_000);
afterAll(async () => stack?.close());

it('finds the right one of 5,000 items, or asks', async () => {
  const lines = d.requests.flatMap((r) => r.lines);
  const wrong: unknown[] = [];
  const asked: string[] = [];
  for (let i = 0; i < lines.length; i += 60) {
    const some = lines.slice(i, i + 60);
    const body = `Please quote\n${some.map((l) => `${l.qty} ${l.unit} ${l.text}`).join('\n')}\n`;
    const { version } = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${i}`, body }, 90_000);
    some.forEach((l, k) => {
      const line = version.lines[k];
      const got = line?.catalog_item_id ? line.sku_snapshot : null;
      if (got === null && l.sku !== null) asked.push(l.text);
      else if (got !== l.sku || (got && Number(line.base_qty) !== l.qty * l.holds)) wrong.push({ ...l, got, base: line?.base_qty });
    });
  }
  expect(wrong).toEqual([]);
  // Of 292 lines that name one item. The rest leave out a grade, or use a word the item list does not have.
  expect(asked.length, asked.join('\n')).toBeLessThanOrEqual(19);
}, 200_000);
