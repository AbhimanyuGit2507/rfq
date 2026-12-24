import fs from 'node:fs';
import path from 'node:path';
import { type ActualLine, type EvalCase, scoreCases, syntheticCatalogCsv } from '@cd/eval';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { repoRoot, type Stack, startStack } from './harness.js';

const cases = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'golden', 'fasteners-synthetic', 'cases.json'), 'utf8'),
) as EvalCase[];

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(syntheticCatalogCsv());
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

it('never puts a wrong item on a synthetic line, and fills in the clear ones', async () => {
  const results: Array<{ case: EvalCase; actual: ActualLine[] }> = [];
  for (const c of cases) {
    const { version } = await stack.quoteFor({
      from: 'Pat <pat@buyerco.test>',
      subject: `RFQ ${c.id}`,
      body: c.via === 'body' ? c.content : 'Hi, please quote the attached list.',
      attachments: c.via === 'csv' ? [{ name: 'list.csv', content: c.content }] : [],
    });
    results.push({
      case: c,
      actual: version.lines.map((l: any) => ({
        chosenSku: l.catalog_item_id ? l.sku_snapshot : null,
        suggestedSkus: (l.alternatives ?? []).map((a: any) => a.sku),
        reason: l.match_reason,
      })),
    });
  }

  const report = scoreCases(results);
  console.log(JSON.stringify(report, null, 2));
  expect(report.outcomes.wrong_match).toBe(0);
  expect(report.outcomes.lost_line).toBe(0);
  expect(report.outcomes.extra_line).toBe(0);
  expect(report.matchCoverage).toBeGreaterThanOrEqual(0.9);
  expect(report.suggestionRecall).toBeGreaterThanOrEqual(0.9);
});
