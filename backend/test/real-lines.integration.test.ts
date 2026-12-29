import fs from 'node:fs';
import path from 'node:path';
import { type ActualLine, type EvalCase, type ExpectedLine, scoreCases } from '@cd/eval';
import { describe, expect, it } from 'vitest';
import { print } from './distributor-flow.js';
import { MeaningService } from '../src/modules/catalog/meaning.service.js';
import { startStack, TENANT } from './harness.js';

/**
 * Lines that real public buyers wrote, read by hand, against a catalog with near misses. The lines are other people's
 * records, so they are not in this repository: REAL_LINES_DIR says where they are, one file for each trade.
 *
 * Half of them are held back: only their totals are shown, so that nobody can tune the rules to them.
 */
interface RealLines {
  /** The rule set that a company of this trade chooses. */
  pack: string;
  items: Array<{ sku: string; name: string }>;
  lines: Array<ExpectedLine & { id: string; qty: number; held: boolean }>;
}

const dir = process.env.REAL_LINES_DIR;
/** REAL_LINES_PER_LIST=4 keeps a model with a small limit from being asked too much at once. */
const PER_LIST = Number(process.env.REAL_LINES_PER_LIST ?? 25);
/** ACCURACY_PROVIDER=groq (and ACCURACY_API_KEY) lets a real model look at what the rules leave open. */
const provider = process.env.ACCURACY_PROVIDER;
const model: Record<string, string> = provider ? { LLM_PRIMARY_PROVIDER: provider, LLM_PRIMARY_API_KEY: process.env.ACCURACY_API_KEY ?? '', LLM_PRIMARY_MODEL: process.env.ACCURACY_MODEL ?? '' } : {};
const quoted = (v: unknown) => `"${String(v).replaceAll('"', '""')}"`;
const trades = dir ? fs.readdirSync(dir).filter((f) => f.endsWith('.lines.json')).map((f) => f.replace('.lines.json', '')) : ['no trade'];
/** REAL_LINES_PACK=general shows how a company does that did not choose the rules of its trade. */
const packFor = (data: RealLines) => process.env.REAL_LINES_PACK ?? data.pack;

describe.each(trades)('real lines: %s', (trade) => {
  it.skipIf(!dir)('reads the lines and measures how many come out right', async () => {
    const data = JSON.parse(fs.readFileSync(path.join(dir!, `${trade}.lines.json`), 'utf8')) as RealLines;
    const s = await startStack(model);
    try {
      await s.api('patch', '/v1/settings', { verticalPack: packFor(data) }).expect(200);
      await s.importCatalog(['Item Number,Description,U/M,Price', ...data.items.map((i) => [i.sku, quoted(i.name), 'EA', '1.00'].join(','))].join('\n'));
      // As it is some minutes after a company has loaded its items.
      const read = async () => {
        const { items, read } = await s.get(MeaningService).progress(TENANT);
        return items > 0 && items === read;
      };
      for (let i = 0; i < 600 && !(await read()); i++) await new Promise((r) => setTimeout(r, 1_000));
      expect(await read()).toBe(true);
      await s.addCustomer({ erpId: 'R-1', name: 'Public Buyer', domain: 'buyer.test' });

      const results: Array<{ case: EvalCase; actual: ActualLine[] }> = [];
      for (let at = 0; at < data.lines.length; at += PER_LIST) {
        const lines = data.lines.slice(at, at + PER_LIST);
        const { version } = await s.quoteFor({
          from: 'Pat <pat@buyer.test>',
          subject: `RFQ ${trade} ${at}`,
          body: 'Hi, please quote the attached list.',
          attachments: [{ name: 'list.csv', content: ['Description,Qty', ...lines.map((l) => `${quoted(l.text)},${l.qty}`)].join('\n') }],
        }, provider ? 300_000 : undefined);
        // Every line has its own place in the list, so a lost or an extra one would shift all that follow.
        expect(version.lines).toHaveLength(lines.length);
        for (const [i, line] of lines.entries()) {
          const got = version.lines[i];
          results.push({
            case: { id: line.id, via: 'csv', content: '', lines: [line] },
            actual: [{ chosenSku: got.catalog_item_id ? got.sku_snapshot : null, qty: got.qty === null ? null : Number(got.qty), suggestedSkus: (got.alternatives ?? []).map((a: any) => a.sku), reason: got.match_reason }],
          });
        }
      }

      const isHeld = new Set(data.lines.filter((l) => l.held).map((l) => l.id));
      const open = scoreCases(results.filter((r) => !isHeld.has(r.case.id)));
      const { failures: _notShown, ...held } = scoreCases(results.filter((r) => isHeld.has(r.case.id)));
      const { failures, ...worked } = open;
      print({ trade, pack: packFor(data), model: provider ?? 'none', worked, held });
      if (process.env.REAL_LINES_OUT) fs.writeFileSync(path.join(process.env.REAL_LINES_OUT, `${trade}.${packFor(data)}.json`), JSON.stringify({ worked, held, failures }, null, 1));
      expect(worked.lines + held.lines).toBe(data.lines.length);
    } finally {
      await s.close();
    }
  }, provider ? 3_600_000 : 1_200_000);
});
