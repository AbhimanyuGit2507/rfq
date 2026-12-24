import { loadDefaultPack } from '@cd/vertical-packs';
import { expect, it } from 'vitest';
import { syntheticCatalogCsv } from './synthetic-catalog.js';

const pack = loadDefaultPack('fasteners');
const PRODUCT: Record<string, string> = { HCS: 'bolt', SHCS: 'bolt', HN: 'nut', FW: 'flat_washer' };
const ALLOWED: Record<string, { grade: string[]; material: string }> = {
  G5Z: { grade: ['grade_5'], material: 'steel' },
  G8Y: { grade: ['grade_8'], material: 'steel' },
  '304': { grade: [], material: 'stainless_304' },
  '316': { grade: [], material: 'stainless_316' },
  '129': { grade: ['class_12_9'], material: 'steel' },
  A2: { grade: ['a2_70'], material: 'stainless_304' },
  A4: { grade: ['a4_80'], material: 'stainless_316' },
};

/** Reads each item's truth from its SKU, so a name style the parser misreads fails here, not on a quote. */
it('reads every catalog name style as what the SKU says', () => {
  const wrong: string[] = [];
  let checked = 0;
  for (const row of syntheticCatalogCsv().split('\n').slice(1)) {
    const [, sku, quoted] = row.match(/^([^,]+),[^,]+,"((?:[^"]|"")*)"/)!;
    const name = quoted!.replaceAll('""', '"');
    const parts = sku!.split('-');
    const metric = parts[1]!.startsWith('M');
    const hasLength = parts[0] === 'HCS' || parts[0] === 'SHCS';
    const suffix = ALLOWED[parts.find((p, i) => i > 1 && p in ALLOWED) ?? ''];
    const got = pack.extract(name);
    const want: Record<string, unknown> = {
      product: PRODUCT[parts[0]!],
      ...(suffix ? { material: suffix.material } : {}),
      ...(parts[0] === 'HCS' ? { head: 'hex' } : {}),
      ...(parts[0] === 'SHCS' ? { head: 'socket' } : {}),
    };
    for (const [k, v] of Object.entries(want)) {
      if (got[k] !== v) wrong.push(`${name}: ${k} ${String(got[k])}, want ${String(v)}`);
    }
    if (got.grade !== undefined && !suffix?.grade.includes(String(got.grade))) {
      wrong.push(`${name}: grade ${String(got.grade)}`);
    }
    if (hasLength) {
      const code = Number(parts[2]);
      const length = metric ? code / 25.4 : code / 100;
      if (Math.abs(Number(got.length) - length) > 0.001) {
        wrong.push(`${name}: length ${String(got.length)}, want ${length}`);
      }
    }
    if (got._ambiguous) wrong.push(`${name}: ambiguous ${String(got._ambiguous)}`);
    checked++;
  }
  expect(wrong).toEqual([]);
  expect(checked).toBeGreaterThan(200);
});
