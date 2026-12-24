import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

const CATALOG = [
  'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
  'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,BX,50,1.5025,0.90',
  'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,BX,50,2.25,1.30',
  'HN-G8,A3,Hex Nut 1/2-13 Grade 8 Yellow Zinc,fasteners,EA,,,0.0375,0.02',
].join('\n');

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(CATALOG);
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

const ask = (subject: string, body: string) => stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject, body });
const itemId = async (sku: string): Promise<string> => {
  const r = await stack.api('get', `/v1/catalog/search?q=${sku}`).expect(200);
  return r.body.items.find((i: { sku: string }) => i.sku === sku).id;
};
const codes = (version: any): string[] => version.exceptions.map((e: { code: string }) => e.code);

describe('an unsure line', () => {
  let quoteId: string;
  let version: any;

  it('is left blank, says why, and offers what it might be', async () => {
    const res = await ask('RFQ 1', 'Please quote\n20 ea 1/2-13 x 2 SS hex bolt\n');
    quoteId = res.quote.id;
    version = res.version;
    const [line] = version.lines;
    expect(line.catalog_item_id).toBeNull();
    expect(line.match_decision).toBe('needs_choice');
    expect(line.match_reason).toContain('stainless');
    expect(line.alternatives.map((a: any) => a.sku).sort()).toEqual(['HB-304', 'HB-316']);
    expect(codes(version)).toContain('UNMATCHED_LINE');
  });

  it('cannot be submitted', async () => {
    await stack.api('post', `/v1/quotes/${quoteId}/submit`, { rowVersion: version.row_version }).expect((r) => {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.status).toBeLessThan(500);
    });
  });

  it('is priced once the rep picks, and the wording is remembered for the next email', async () => {
    const picked = await stack
      .api('post', `/v1/quotes/${quoteId}/lines/${version.lines[0].id}/swap`, {
        rowVersion: version.row_version,
        catalogItemId: await itemId('HB-316'),
      })
      .expect(201);
    version = picked.body.version;
    expect(version.lines[0]).toMatchObject({ sku_snapshot: 'HB-316', match_reason: 'Chosen by a rep' });
    expect(Number(version.lines[0].unit_price)).toBe(2.25);
    expect(codes(version)).not.toContain('UNMATCHED_LINE');

    const done = await stack.api('post', `/v1/quotes/${quoteId}/submit`, { rowVersion: version.row_version }).expect(201);
    expect(done.body.version.status).toBe('approved');

    const next = await ask('RFQ 2', 'Please quote\n75 1/2-13 x 2 SS hex bolt\n');
    expect(next.version.lines[0]).toMatchObject({
      sku_snapshot: 'HB-316',
      match_stage: 'ALIAS_CUSTOMER',
      match_reason: 'This customer used the same wording before',
    });
  });
});

describe('a choice that differs from what the buyer asked for', () => {
  it('stays flagged through later edits and goes to a manager', async () => {
    const { quote, version } = await ask('RFQ 3', 'Please quote\n10 ea 1/2-13 x 2 304 hex bolt\n');
    expect(version.lines[0].sku_snapshot).toBe('HB-304');
    const swapped = await stack
      .api('post', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}/swap`, {
        rowVersion: version.row_version,
        catalogItemId: await itemId('HB-316'),
      })
      .expect(201);
    expect(codes(swapped.body.version)).toContain('LOW_SKU_CONFIDENCE');

    const edited = await stack
      .api('patch', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}`, {
        rowVersion: swapped.body.version.row_version,
        qty: '12',
      })
      .expect(200);
    const kept = edited.body.version.exceptions.find((e: any) => e.code === 'LOW_SKU_CONFIDENCE');
    expect(kept).toMatchObject({ severity: 'critical' });
    expect(kept.message).toContain('stainless 304, item is stainless 316');
  });
});

describe('a price far below cost', () => {
  it('goes to a manager instead of failing, and can be undone', async () => {
    const { quote, version } = await ask('RFQ 4', 'Please quote\n14 ea 1/2-13 x 2 304 hex bolt\n');
    const line = version.lines[0];
    const path = `/v1/quotes/${quote.id}/lines/${line.id}`;
    const low = await stack.api('patch', path, { rowVersion: version.row_version, unitPrice: '0.0001' }).expect(200);
    expect(low.body.version.lines[0].unit_price).toMatch(/^0\.0001/);
    expect(codes(low.body.version)).toContain('MARGIN_FLOOR_BREACH');

    const undone = await stack.api('patch', path, { rowVersion: low.body.version.row_version, unitPrice: null }).expect(200);
    expect(undone.body.version.lines[0]).toMatchObject({ unit_price: line.unit_price, price_source: line.price_source });
    expect(codes(undone.body.version)).not.toContain('MARGIN_FLOOR_BREACH');
  });
});

describe('the PDF', () => {
  it('is a separate marked draft until approval, and never shows old numbers', async () => {
    const { quote, version } = await ask('RFQ 4', 'Please quote\n100 ea 1/2-13 hex nut grade 8\n');
    expect(version.lines[0].sku_snapshot).toBe('HN-G8');
    const draft = await stack.api('post', `/v1/quotes/${quote.id}/render`).expect(201);
    expect(draft.body.url).toContain('-draft.pdf');

    const edited = await stack
      .api('patch', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}`, { rowVersion: version.row_version, qty: '200' })
      .expect(200);
    await stack.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: edited.body.version.row_version }).expect(201);
    const final = await stack.api('post', `/v1/quotes/${quote.id}/render`).expect(201);
    expect(final.body.url).not.toContain('-draft');
    expect(final.body.sha256).not.toBe(draft.body.sha256);
  });
});

describe('a buyer link', () => {
  it('cannot accept a quote that has since been revised', async () => {
    const { quote, version } = await ask('RFQ 5', 'Please quote\n60 ea 1/2-13 hex nut grade 8\n');
    await stack.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version }).expect(201);
    const link = await stack.api('post', `/v1/quotes/${quote.id}/buyer-link`).expect(201);
    await stack.api('get', `/v1/buyer-links/${link.body.token}`).expect(200);
    await stack.api('post', `/v1/quotes/${quote.id}/new-version`).expect(201);

    await stack.api('get', `/v1/buyer-links/${link.body.token}`).expect(409);
    await stack.api('post', `/v1/buyer-links/${link.body.token}/respond`, { action: 'accept', buyerName: 'Sam' }).expect(409);
    const after = await stack.api('get', `/v1/quotes/${quote.id}`).expect(200);
    expect(after.body.quotation.outcome).not.toBe('won');
  });
});
