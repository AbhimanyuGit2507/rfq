import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LearningService } from '../src/modules/learning/learning.service.js';
import { ReplayService } from '../src/modules/reports/replay.service.js';
import { type Stack, startStack, TENANT } from './harness.js';

/** What the items are called, and what buyers call them. No word of the one is in the other. */
const GOODS = [
  ['GLV-L', 'Nitrile Exam Glove', 'blue hand covers'],
  ['LNR-55', 'Trash Liner Heavy', 'can bags extra strong'],
  ['TWL-1', 'Shop Towel Roll', 'garage wipes on a spool'],
  ['MOP-1', 'Wet Mop Head Cotton', 'floor swab refill'],
  ['TPE-1', 'Caution Tape', 'barrier ribbon bright'],
  ['LMP-1', 'Fluorescent Lamp', 'tube light office'],
  ['PEN-1', 'Ballpoint Pen', 'writing sticks desk'],
  ['BAT-1', 'Alkaline Battery', 'small power cells'],
] as const;
const CUSTOMERS = ['one', 'two', 'three', 'four'];

let s: Stack;
const ids: Record<string, string> = {};
const file = (rows: string[][]) => Buffer.from([['Quote No', 'Quote Date', 'Customer', 'Buyer description', 'Qty', 'Item'], ...rows].map((r) => r.join(',')).join('\n')).toString('base64');
const load = (rows: string[][], save = true, status = 201) => s.api('post', '/v1/learning/imports', { name: 'past.csv', content: file(rows), save }).expect(status);
const view = async () => (await s.api('get', '/v1/learning').expect(200)).body;
const tested = async () => {
  for (let i = 0; i < 100; i++) {
    const v = await view();
    if (!v.testing) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('The test did not end');
};
let n = 0;
const ask = (who: string, lines: string[]) => s.quoteFor({ from: `Pat <pat@${who}.test>`, subject: `RFQ ${++n}`, body: `Please quote\n${lines.map((l, i) => `${i + 2} ea ${l}`).join('\n')}\n` });
const itemId = async (sku: string): Promise<string> => (await s.api('get', `/v1/catalog/search?q=${sku}`).expect(200)).body.items.find((i: { sku: string }) => i.sku === sku).id;
/** Gives every line the item that `skuOf` says, where it has another one, and approves the quote. */
async function approve({ quote, version }: { quote: any; version: any }, skuOf: (line: any, i: number) => string) {
  let row = version.row_version;
  for (const [i, line] of version.lines.entries()) {
    const sku = skuOf(line, i);
    if (line.sku_snapshot === sku) continue;
    row = (await s.api('post', `/v1/quotes/${quote.id}/lines/${line.id}/swap`, { rowVersion: row, catalogItemId: await itemId(sku) }).expect(201)).body.version.row_version;
  }
  const done = await s.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: row }).expect(201);
  expect(done.body.version.status).toBe('approved');
}
const day = (i: number) => new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
/** 400 lines on 400 quotes, on as many days. */
const PAST = Array.from({ length: 400 }, (_, i) => {
  const [sku, , words] = GOODS[i % GOODS.length]!;
  return [`Q-${i}`, day(i), CUSTOMERS[i % 3]!, words, '5', sku];
});

beforeAll(async () => {
  s = await startStack();
  await s.api('patch', '/v1/settings', { verticalPack: 'general' }).expect(200);
  await s.importCatalog(['sku,name,base_uom,list_price', ...GOODS.map(([sku, name]) => `${sku},${name},EA,10`), 'HCS-38-2,Hex Cap Screw 3/8-16 x 2 Grade 8 Zinc,EA,1'].join('\n'));
  for (const name of CUSTOMERS) ids[name] = await s.addCustomer({ erpId: name, name, domain: `${name}.test` });
}, 240_000);
afterAll(() => s?.close());

describe('loading past quotes', () => {
  it('says which rows can teach nothing, and saves nothing yet', async () => {
    const [good] = PAST;
    const { body } = await load([good!, good!, ['Q-x', day(3), 'one', 'something odd', '1', 'GONE-1'], ['Q-y', day(3), 'one', 'wet mop head COTTON', '1', 'MOP-1'], ['Q-z', '', 'stranger', 'floor swab refill', '1', 'MOP-1']], false);
    expect(body).toMatchObject({ ready: 2, saved: null, problemCount: 3 });
    expect(body.problems.map((p: any) => [p.row, p.message])).toEqual([
      [3, 'The same line is in the file twice'],
      [4, 'GONE-1 is not in your items'],
      [5, 'This is the text of your item, not what the buyer wrote'],
    ]);
    expect(body.notes).toEqual([expect.stringMatching(/^1 customer in the file is not in your customer list/), expect.stringMatching(/have no date/)]);
    expect(await view()).toMatchObject({ state: 'learning', examples: 0, imports: [] });
  });

  it('refuses to fill in anything before the test is passed', async () => {
    await s.api('patch', '/v1/learning', { fill: true }).expect(409);
  });

  it('learns from the file, tests itself on it, and tells the admins that it passed', async () => {
    const { body } = await load(PAST);
    expect(body).toMatchObject({ ready: 400, saved: { added: 400 } });
    const v = await tested();
    expect(v).toMatchObject({ state: 'ready', examples: 400, fromPastQuotes: 400, customers: 3, imports: [{ file: 'past.csv', lines: 400, by: 'Admin' }] });
    expect(v.test).toMatchObject({ tested: 320, alone: 320, aloneRight: 320, firstRight: 1 });
    expect((await s.api('get', '/v1/notifications').expect(200)).body.items.map((i: any) => i.kind)).toContain('learning.ready');
    // The same file again adds nothing.
    expect((await load(PAST)).body).toMatchObject({ ready: 0, saved: null });
  });

  it('holds no more than the workspace may have, and takes the newest', async () => {
    const more = Array.from({ length: 1_700 }, (_, i) => [`M-${i}`, day(i), 'one', `other words ${i}`, '1', 'PEN-1']);
    const { body } = await load(more, false);
    expect(body.ready).toBe(1_600);
    expect(body.notes[0]).toMatch(/can hold 2,000 lines of past quotes, and 400 are loaded\. The newest 1,600/);
  });

  it('keeps repeats of a file without quote numbers and dates, and leaves out what cannot be compared in full', async () => {
    const check = async (rows: string[][]) => (await load(rows, false)).body;
    const same = ['', '', '', 'barrier ribbon wide', '1', 'TPE-1'];
    expect(await check([same, same, same])).toMatchObject({ ready: 3, problemCount: 0 });
    // Half of the last character would stand at the limit, which no database takes.
    const long = `${'x'.repeat(148)} ${'y'.repeat(148)} 😀😀 3/4`;
    expect((await check([['Q-l', day(1), 'one', long, '1', 'TPE-1']])).problems[0].message).toBe('The text is longer than 300 characters');
  });

  it('does not test past quotes on what it was told about them', async () => {
    const [line] = await s.get(ReplayService).pastQuotes(TENANT, [
      { row: 2, quote: 'Q-0', customer: 'one', asked: GOODS[0][2], partNumber: null, qty: '1', uom: null, item: 'GLV-L', price: null },
    ]);
    expect(line!.result).not.toBe('same');
  });
});

describe('at work', () => {
  const words = GOODS.map((g) => g[2]);

  it('only suggests until somebody lets it fill in lines', async () => {
    const quote = await ask('two', [words[0]!]);
    const { version } = quote;
    expect(version.lines[0]).toMatchObject({ catalog_item_id: null, match_decision: 'needs_choice', match_reason: `Your past quotes have GLV-L for “${words[0]}”` });
    expect(version.lines[0].alternatives[0].sku).toBe('GLV-L');
    await approve(quote, () => 'GLV-L');
  });

  it('then fills in what it is sure of, says why, and leaves about one in ten to a person', async () => {
    expect((await s.api('patch', '/v1/learning', { fill: true }).expect(200)).body.state).toBe('filling');
    const quote = await ask('four', [...words]);
    const filled = quote.version.lines.filter((l: any) => l.match_stage === 'LEARNED');
    expect(filled.length).toBeGreaterThan(3);
    for (const l of quote.version.lines) {
      const i = quote.version.lines.indexOf(l);
      if (filled.includes(l)) expect(l).toMatchObject({ sku_snapshot: GOODS[i]![0], match_decision: 'matched', match_reason: `Your past quotes have this item for “${words[i]}”` });
      else expect(l).toMatchObject({ catalog_item_id: null });
    }
    // Another item, or other words, are left to a person.
    expect((await ask('four', ['floor swab refill purple'])).version.lines[0].catalog_item_id).toBeNull();

    await approve(quote, (_, i) => GOODS[i]![0]);
    const v = await view();
    expect(v).toMatchObject({ state: 'filling', examples: 409, live: { answered: 8, right: 8, checks: 8 - filled.length } });
    // What it filled in itself is not one more person's word for it.
    const { body } = await s.api('get', '/v1/aliases').expect(200);
    expect(body.items.filter((a: any) => a.customer_id === ids.four)).toHaveLength(8 - filled.length);
  });

  it('does not take the finish that others mean for what this customer means', async () => {
    await s.api('patch', '/v1/settings', { verticalPack: 'fasteners' }).expect(200);
    await load(Array.from({ length: 6 }, (_, i) => [`C-${i}`, day(410 + i), CUSTOMERS[i % 3]!, '3/8-16 x 2 frame bolts', '1', 'HCS-38-2']));
    await tested();
    const line = async (who: string) => (await ask(who, ['3/8-16 x 2 frame bolts'])).version.lines[0];
    expect(await line('four')).toMatchObject({ catalog_item_id: null });
    // Those who wrote it themselves are known to mean it. One of these may be left to a person as a check.
    const own = [await line('one'), await line('two'), await line('one')];
    expect(own.some((l) => l.match_stage === 'LEARNED' && l.sku_snapshot === 'HCS-38-2')).toBe(true);
    await s.api('patch', '/v1/settings', { verticalPack: 'general' }).expect(200);
  });

  it('does not learn twice from a quote that was approved here and stands in a file', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { body } = await load([['ERP-77', today, 'four', words[0]!, '2', 'GLV-L'], ['ERP-78', day(500), 'four', words[0]!, '2', 'GLV-L']], false);
    expect(body.ready).toBe(1);
    expect(body.notes).toContain('1 line was approved in Counterdesk and is known already.');
  });

  it('leaves alone what somebody switched off among the buyer wording', async () => {
    const guess = async () => (await s.get(LearningService).inUse(TENANT))!.guess(words[0]!, ids.two!);
    const before = (await guess())!.votes;
    const { items } = (await s.api('get', '/v1/aliases').expect(200)).body;
    const own = items.find((a: any) => a.customer_id === ids.two && a.raw_text_norm === words[0]);
    // It can be found by the buyer's words, and by the item it means.
    const found = async (q: string) => (await s.api('get', `/v1/aliases?q=${encodeURIComponent(q)}`).expect(200)).body.items.map((a: any) => a.id);
    expect(await found(words[0]!)).toContain(own.id);
    expect(await found('GLV-L')).toContain(own.id);
    expect(await found('nobody ever wrote this')).toEqual([]);
    await s.api('patch', `/v1/aliases/${own.id}`, { status: 'retired' }).expect(200);
    const { version } = await ask('two', [words[0]!]);
    expect(version.lines[0]).toMatchObject({ catalog_item_id: null });
    expect(version.lines[0].match_reason).not.toMatch(/past quotes/);
    const entry = (await s.api('get', '/v1/learning/entries?q=two').expect(200)).body.items.find((e: any) => e.wording === words[0]);
    expect(entry).toMatchObject({ sku: 'GLV-L', unused: 'reference' });
    await s.api('patch', `/v1/aliases/${own.id}`, { status: 'active' }).expect(200);
    expect((await guess())!.votes).toBe(before);
  });

  it('stops by itself when people keep changing its answers, and says so', async () => {
    const quote = await ask('three', [...words]);
    await approve(quote, (_, i) => GOODS[(i + 1) % GOODS.length]![0]);
    const v = await view();
    expect(v).toMatchObject({ state: 'paused', live: { answered: 16, right: 8 } });
    expect((await s.api('get', '/v1/notifications').expect(200)).body.items.map((i: any) => i.kind)).toContain('learning.paused');
    expect((await ask('four', ['garage wipes on a spool small power cells'])).version.lines[0].catalog_item_id).toBeNull();
    const wrong = (await s.api('get', '/v1/learning/entries?wrong=true').expect(200)).body.items;
    expect(wrong).toHaveLength(8);
    expect(wrong[0].said).not.toBe(wrong[0].sku);
    // Switched on again it is judged from here on.
    expect((await s.api('patch', '/v1/learning', { fill: true }).expect(200)).body).toMatchObject({ state: 'filling', live: { answered: 0 } });
  });

  it('uses nothing of a customer whose memory is off, and forgets them for good', async () => {
    const before = await view();
    await s.api('patch', `/v1/customers/${ids.four}/memory`, { on: false }).expect(200);
    await approve(await ask('four', [words[0]!]), () => 'GLV-L');
    expect((await view()).examples).toBe(before.examples);
    await s.api('delete', `/v1/customers/${ids.three}/memory`).expect(200);
    const left = (await s.api('get', '/v1/learning/entries?q=three').expect(200)).body.items;
    expect(left).toHaveLength(0);
  });
});

describe('what the company can do with it', () => {
  it('download it, delete one line, take a file back, switch it off and delete all', async () => {
    const { text } = await s.api('get', '/v1/learning/export').expect(200);
    expect(text.split('\n')[0]).toBe('Buyer wrote,Item number,Item,Customer number,Customer,From,Date');
    expect(text).toContain('blue hand covers,GLV-L,Nitrile Exam Glove,one,one,Past quote,2025-01-01');

    const [first] = (await s.api('get', '/v1/learning/entries?q=PEN-1').expect(200)).body.items;
    const { examples, imports } = await view();
    await s.api('delete', `/v1/learning/entries/${first.id}`).expect(200);
    await s.api('delete', `/v1/learning/entries/${first.id}`).expect(404);
    expect((await view()).examples).toBe(examples - 1);

    expect(imports.map((i: any) => i.lines)).toEqual([6, 400]);
    for (const i of imports) await s.api('delete', `/v1/learning/imports/${i.id}`).expect(200);
    const after = await tested();
    // It was allowed to fill in lines and can no longer show that it is good enough, so it stops.
    expect(after).toMatchObject({ state: 'paused', fromPastQuotes: 0, imports: [] });
    // Deleted is gone from the very next answer. What a person approved here stays.
    const left = (await s.get(LearningService).inUse(TENANT))!;
    expect(left.guess('garage wipes on a spool', ids.one!)).toBeNull();
    expect(left.guess('blue hand covers', ids.two!)).toMatchObject({ votes: 1 });

    expect((await s.api('patch', '/v1/learning', { on: false }).expect(200)).body.state).toBe('off');
    await s.api('patch', '/v1/learning', { on: true }).expect(200);
    await s.api('delete', '/v1/learning').expect(200);
    expect(await tested()).toMatchObject({ state: 'learning', examples: 0, test: null, mayFill: false });
    expect(await s.get(LearningService).inUse(TENANT)).toBeNull();
  });

  it('ask for the paid setup, which raises the limit once we agree to it', async () => {
    await s.api('post', '/v1/learning/setup').expect(200);
    expect((await view()).past).toMatchObject({ allowed: 2_000, askedAt: expect.any(String), setup: { lines: 30_000, once: 2_500 } });
    await s.get(LearningService).allowPast(TENANT, 30_000);
    expect((await view()).past).toMatchObject({ allowed: 30_000, askedAt: null });
    const many = Array.from({ length: 30_500 }, (_, i) => [`B-${i}`, day(i % 700), CUSTOMERS[i % 3]!, `${GOODS[i % 8]![2]} type ${i % 900}`, '1', GOODS[i % 8]![0]]);
    const from = Date.now();
    const { body } = await load(many);
    expect(body.saved).toEqual({ added: 30_000, updated: 0 });
    expect(Date.now() - from).toBeLessThan(30_000);
    // While it tests itself on 30,000 lines, others go on working.
    const during = Date.now();
    expect((await view()).testing).toBe(true);
    expect(Date.now() - during).toBeLessThan(1_000);
    expect((await tested()).test.tested).toBe(3_000);
  });

  it('is only for those who look after the workspace', async () => {
    await request(s.app.getHttpServer()).get('/v1/learning').expect(401);
  });
});
