import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SidecarClient } from '../src/modules/understanding/sidecar.client.js';
import { type Stack, startStack } from './harness.js';

const CATALOG = [
  'sku,mpn,name,category,base_uom,uom_2,factor_2,list_price,standard_cost',
  'HB-304,A1,Hex Bolt 1/2-13 x 2 304 Stainless Steel,fasteners,EA,BX,50,1.5025,0.90',
  'HB-316,A2,Hex Bolt 1/2-13 x 2 316 Stainless Steel,fasteners,EA,BX,50,2.25,1.30',
  'FT-1,A4,Fitting grease straight 1/4-28 zerk,fasteners,EA,,,0.8,0.4',
  'FT-2,A5,Fitting hose straight 1/4-28 barb brass,fasteners,EA,,,0.9,0.4',
  'FT-3,A6,Fitting tube straight 1/4-28 flare,fasteners,EA,,,0.7,0.4',
].join('\n');

let stack: Stack;
const customers: Record<string, string> = {};
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(CATALOG);
  for (const name of ['one', 'two', 'three']) customers[name] = await stack.addCustomer({ erpId: name, name, domain: `${name}.test` });
});
afterAll(async () => {
  await stack?.close();
});

let n = 0;
const ask = (who: string, line: string) => stack.quoteFor({ from: `Pat <pat@${who}.test>`, subject: `RFQ ${++n}`, body: `Please quote\n${line}\n` });
const itemId = async (sku: string): Promise<string> =>
  (await stack.api('get', `/v1/catalog/search?q=${sku}`).expect(200)).body.items.find((i: { sku: string }) => i.sku === sku).id;
/** The rep picks the item for the only line and approves the quote. */
async function pick({ quote, version }: { quote: any; version: any }, sku: string) {
  const picked = await stack
    .api('post', `/v1/quotes/${quote.id}/lines/${version.lines[0].id}/swap`, { rowVersion: version.row_version, catalogItemId: await itemId(sku) })
    .expect(201);
  const done = await stack.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: picked.body.version.row_version }).expect(201);
  expect(done.body.version.status).toBe('approved');
}
const memory = async (who: string) => (await stack.api('get', `/v1/customers/${customers[who]}/memory`).expect(200)).body;
const shared = async () => (await stack.api('get', '/v1/aliases').expect(200)).body.items.filter((a: any) => a.customer_id === null);

describe('nearly the same words', () => {
  it('offer the item this customer got before, first and with the reason, and still ask', async () => {
    await pick(await ask('one', '20 ea 1/2-13 x 2 SS hex bolt'), 'HB-316');
    const { version } = await ask('one', '35 ea hex bolts SS 1/2-13 x 2');
    const [line] = version.lines;
    expect(line).toMatchObject({ catalog_item_id: null, match_decision: 'needs_choice' });
    expect(line.alternatives[0].sku).toBe('HB-316');
    expect(line.match_reason).toBe('This customer got HB-316 for nearly the same words before: “1/2-13 x 2 ss hex bolt”');
  });

  it('say nothing about another customer', async () => {
    const [line] = (await ask('two', '35 ea hex bolts SS 1/2-13 x 2')).version.lines;
    expect(line.match_reason).not.toContain('before');
  });

  it('say nothing about another size', async () => {
    const [line] = (await ask('one', '35 ea hex bolts SS 1/2-13 x 3')).version.lines;
    expect(line.match_reason).not.toContain('before');
  });
});

describe('switched off for a customer', () => {
  it('nothing remembered is used and nothing new is learned', async () => {
    await stack.api('patch', `/v1/customers/${customers.one}/memory`, { on: false }).expect(200);
    const same = await ask('one', '20 ea 1/2-13 x 2 SS hex bolt');
    expect(same.version.lines[0].catalog_item_id).toBeNull();
    expect((await ask('one', '35 ea hex bolts SS 1/2-13 x 2')).version.lines[0].match_reason).not.toContain('before');
    await pick(same, 'HB-304');
    expect(await memory('one')).toMatchObject({ on: false, wordingCount: 1, wordings: [{ sku: 'HB-316', confirmedBy: 'Admin', timesConfirmed: 1 }] });
  });

  it('it picks up again where it was', async () => {
    await stack.api('patch', `/v1/customers/${customers.one}/memory`, { on: true }).expect(200);
    expect((await ask('one', '20 ea 1/2-13 x 2 SS hex bolt')).version.lines[0].sku_snapshot).toBe('HB-316');
  });
});

describe('wiped for a customer', () => {
  it('nothing learned is left, also not in what is used for everyone, and lists stay', async () => {
    const words = '1/2-13 x 2 SS hex bolt';
    await pick(await ask('two', `20 ea ${words}`), 'HB-316');
    expect((await shared()).map((a: any) => a.raw_text_norm)).toEqual([words.toLowerCase()]);

    const list = Buffer.from('Customer,Customer Part Number,Our Item\none,LIST-1,HB-304').toString('base64');
    await stack.api('post', '/v1/lists', { kind: 'part_numbers', name: 'list.csv', content: list, save: true }).expect(201);

    const gone = await stack.api('delete', `/v1/customers/${customers.one}/memory`).expect(200);
    expect(gone.body).toMatchObject({ wordings: 1 });
    expect(await memory('one')).toMatchObject({ on: true, wordingCount: 0, numberCount: 0, wordings: [], numbers: [] });
    expect(await shared()).toEqual([]);
    expect(await memory('two')).toMatchObject({ wordingCount: 1 });
    expect((await ask('one', `20 ea ${words}`)).version.lines[0].catalog_item_id).toBeNull();
    const byNumber = await stack.quoteFor({
      from: 'Pat <pat@one.test>',
      subject: 'RFQ by number',
      body: 'Please quote the attached list.',
      attachments: [{ name: 'l.csv', content: 'Part Number,Description,Qty,UOM\nLIST-1,,5,EA\n' }],
    });
    expect(byNumber.version.lines[0].sku_snapshot).toBe('HB-304');

    const events = (await stack.api('get', '/v1/audit').expect(200)).body.items;
    const wiped = events.find((e: any) => e.action === 'customer.memory_wiped');
    expect(wiped).toMatchObject({ entity_id: customers.one, after: { wordings: 1 } });
    expect(JSON.stringify(wiped)).not.toContain('hex');
  });

  it('one wording can go by itself, once, and only through its own customer', async () => {
    const [w] = (await memory('two')).wordings;
    await stack.api('delete', `/v1/customers/${customers.one}/memory/wordings/${w.id}`).expect(404);
    await stack.api('delete', `/v1/customers/${customers.two}/memory/wordings/${w.id}`).expect(200);
    await stack.api('delete', `/v1/customers/${customers.two}/memory/wordings/${w.id}`).expect(404);
    expect(await memory('two')).toMatchObject({ wordingCount: 0 });
  });
});

describe('the order of suggestions', () => {
  it.each([
    ['fitting straight 1/4-28 for greasing bearings', 'FT-1'],
    ['fitting straight 1/4-28 for rubber hose', 'FT-2'],
  ])('comes from what the items mean: %s', async (line, sku) => {
    const [asked] = (await ask('three', `40 ea ${line}`)).version.lines;
    expect(asked.catalog_item_id).toBeNull();
    expect(asked.alternatives[0].sku).toBe(sku);
  });

  it('is not needed for a quote', async () => {
    const away = vi.spyOn(stack.get<SidecarClient>(SidecarClient), 'likeness').mockRejectedValue(new Error('away'));
    const [asked] = (await ask('three', '40 ea fitting straight 1/4-28 for greasing bearings')).version.lines;
    expect(away).toHaveBeenCalled();
    expect(asked.alternatives.map((a: any) => a.sku).sort()).toEqual(['FT-1', 'FT-2', 'FT-3']);
    away.mockRestore();
  });
});
