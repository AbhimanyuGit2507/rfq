import fs from 'node:fs';
import { asEmail, dummyDistributor } from '@cd/eval';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { type Stack, startStack } from './harness.js';

/**
 * The matching half of odoo-distributor.integration.test.ts, which needs no ERP and so runs every time.
 *
 * ACCURACY_PROVIDER=groq (and ACCURACY_API_KEY) sends the requests as people write them, in sentences and tables, for a
 * real model to read. The built-in stand-in for the model only reads plain lists. The model is not asked to review the
 * suggestions: that takes most of the calls and cannot choose an item.
 */
const provider = process.env.ACCURACY_PROVIDER;
const d = dummyDistributor({ requests: 60 });
const print = (value: unknown) => fs.writeSync(1, `${JSON.stringify(value)}\n`);
const csv = (value: unknown) => `"${String(value ?? '').replaceAll('"', '""')}"`;

let stack: Stack;
beforeAll(async () => {
  stack = await startStack(
    provider ? { LLM_PRIMARY_PROVIDER: provider, LLM_PRIMARY_API_KEY: process.env.ACCURACY_API_KEY ?? '', LLM_PRIMARY_MODEL: process.env.ACCURACY_MODEL ?? '' } : {},
  );
  const llm = stack.get<LlmService>(LlmService);
  const run = llm.run.bind(llm);
  if (provider) {
    llm.run = (async (...args: Parameters<typeof run>) => {
      if (args[0] === 'rerank') throw new Error('Left out of this test');
      return run(...args);
    }) as typeof llm.run;
  }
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

it.skipIf(provider)('finds the right one of 5,000 items, or asks', async () => {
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
  // Of 292 lines that name one item. The rest leave out the class of a stainless screw, or share only a number or "cap".
  expect(asked.length, asked.join('\n')).toBeLessThanOrEqual(7);
}, 200_000);

it.runIf(provider)('reads every line of an email the way people write them', async () => {
  const count = { lines: 0, right: 0, openRightly: 0, asked: 0 };
  const wrong: unknown[] = [];
  const from = Number(process.env.ACCURACY_FROM ?? 0);
  for (const k of Array.from({ length: Number(process.env.ACCURACY_REQUESTS ?? 20) }, (_, i) => from + i)) {
    const r = d.requests[k]!;
    const { version } = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${k}`, body: asEmail(r, k) }, 900_000);
    const before = wrong.length;
    const open: unknown[] = [];
    if (version.lines.length !== r.lines.length) wrong.push({ email: k, lines: version.lines.map((l: any) => l.raw_buyer_text), wanted: r.lines.map((l) => l.text) });
    else {
      r.lines.forEach((l, i) => {
        const line = version.lines[i];
        const got = line.catalog_item_id ? line.sku_snapshot : null;
        count.lines++;
        if (got === null) count[l.sku ? 'asked' : 'openRightly']++;
        if (got === null && l.sku) open.push({ text: l.text, sku: l.sku, read: line.raw_buyer_text, why: line.match_reason, first: line.alternatives?.[0]?.sku });
        if (got ? got !== l.sku || Number(line.base_qty) !== l.qty * l.holds : Number(line.requested_qty ?? line.qty) !== l.qty) {
          wrong.push({ email: k, ...l, got, read: [line.requested_qty, line.requested_uom, line.qty, line.uom, line.base_qty, line.raw_buyer_text] });
        } else if (got) count.right++;
      });
    }
    print({ email: k, ...count, wrong: wrong.slice(before), open });
  }
  expect(wrong).toEqual([]);
}, 3_600_000);
