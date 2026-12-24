import fs from 'node:fs';
import path from 'node:path';
import { type ActualLine, type EvalCase, scoreCases, syntheticCatalogCsv } from '@cd/eval';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { repoRoot, type Stack, TENANT, startStack } from './harness.js';

const cases = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'golden', 'fasteners-synthetic', 'cases.json'), 'utf8'),
) as EvalCase[];

/** ACCURACY_PROVIDER=groq (and ACCURACY_API_KEY) runs the same lines through a real model. */
const provider = process.env.ACCURACY_PROVIDER;
const realModel: Record<string, string> = provider
  ? { LLM_PRIMARY_PROVIDER: provider, LLM_PRIMARY_API_KEY: process.env.ACCURACY_API_KEY ?? '', LLM_PRIMARY_MODEL: process.env.ACCURACY_MODEL ?? '' }
  : {};
// Emails in plain sentences. The built-in mock cannot read those, so they are for a real model only.
if (provider) {
  cases.push(...(JSON.parse(fs.readFileSync(path.join(repoRoot, 'golden', 'fasteners-synthetic', 'real-model-cases.json'), 'utf8')) as EvalCase[]));
}

/** Straight to the terminal: the test runner may hide console output when the test passes. */
const print = (value: unknown) => fs.writeSync(1, `${JSON.stringify(value, null, 2)}\n`);

let stack: Stack;
beforeAll(async () => {
  stack = await startStack(realModel);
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
    }, provider ? 600_000 : undefined);
    results.push({
      case: c,
      actual: version.lines.map((l: any) => ({
        chosenSku: l.catalog_item_id ? l.sku_snapshot : null,
        qty: l.qty === null ? null : Number(l.qty),
        suggestedSkus: (l.alternatives ?? []).map((a: any) => a.sku),
        reason: l.match_reason,
      })),
    });
  }

  const report = scoreCases(results);
  print(report);
  if (provider) {
    const calls = await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) =>
      tx.llmCall.groupBy({ by: ['task', 'model', 'outcome'], _count: true, _sum: { input_tokens: true, output_tokens: true } }),
    );
    print({ calls, lines: results.map((r) => ({ id: r.case.id, actual: r.actual })) });
  }
  expect(report.outcomes.wrong_match).toBe(0);
  expect(report.wrongQty).toBe(0);
  expect(report.outcomes.lost_line).toBe(0);
  expect(report.outcomes.extra_line).toBe(0);
  expect(report.matchCoverage).toBeGreaterThanOrEqual(0.9);
  expect(report.suggestionRecall).toBeGreaterThanOrEqual(0.9);
}, provider ? 3_600_000 : undefined);
