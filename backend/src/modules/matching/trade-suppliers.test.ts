import { decideFromSearch, evidenceFor, loadDefaultPack } from '@cd/vertical-packs';
import { describe, expect, it } from 'vitest';
import { tradeSupplier } from '@cd/eval';

/** Every item is looked at. What a search leaves out is tested with a database in trades.integration.test.ts. */
describe.each(['pvf', 'electrical'] as const)('a made-up %s supplier', (trade) => {
  const pack = loadDefaultPack(trade);
  const { items, lines } = tradeSupplier(trade, 250);
  const answers = lines.map((line) => {
    const requested = pack.extract(line.text);
    const unread = pack.unread(line.text);
    const { chosen } = decideFromSearch(
      items.map((item) => {
        const evidence = evidenceFor(requested, item, pack, unread);
        return { catalogItemId: item.sku, sku: item.sku, name: item.name, score: 1, stage: 'RETRIEVAL' as const, evidence, conflicts: evidence.filter((e) => e.state === 'conflict') as never };
      }),
    );
    return { ...line, got: chosen?.sku ?? null };
  });

  it('names every item once', () => {
    expect(new Set(items.map((i) => i.sku)).size).toBe(items.length);
    expect(new Set(items.map((i) => i.name)).size).toBe(items.length);
  });

  it('never gets a wrong item, or one for a line that leaves something open', () => {
    expect(answers.filter((a) => a.got !== null && a.got !== a.sku)).toEqual([]);
  });

  it('gets at least 95 in 100 of the clear lines without a question', () => {
    const clear = answers.filter((a) => a.kind === 'clear');
    expect(clear.filter((a) => a.got).length / clear.length).toBeGreaterThan(0.95);
  });
});
