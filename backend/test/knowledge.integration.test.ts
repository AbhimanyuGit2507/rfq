import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { startStack, TENANT, type Stack } from './harness.js';

const ITEMS = [
  ['TB-55', 'Can Liner, Black, 55 Gallon'], ['TB-33', 'Can Liner, White, 33 Gallon'],
  ['TW-1', 'Shop Towel, Blue, 55 Sheet'], ['GD-1', 'Garbage Can, Black, 55 Gallon'],
  ['WD-1', 'Flanged Sprocket Widget, Red'], ['WD-2', 'Flanged Sprocket Widget, Green'],
];

let s: Stack;
/** What the model is given and what it says, where a test needs it to speak. */
let seen: any[] = [];
let answer: ((line: any) => object) | null = null;
const itemId = async (sku: string) => (await s.api('get', `/v1/catalog/search?q=${sku}`).expect(200)).body.items.find((i: any) => i.sku === sku).id as string;
/** The model names this item and gives no proof. */
const names = (sku: string) => (l: any) => {
  const c = l.candidates.find((x: any) => x.sku === sku);
  return c ? { orderedIds: [c.idShort], pick: c.idShort } : {};
};
const base64 = (text: string) => Buffer.from(text).toString('base64');
const view = async () => (await s.api('get', '/v1/knowledge').expect(200)).body;
const add = (wordings: string[], status = 201) => s.api('post', '/v1/knowledge/terms', { wordings }).expect(status);
const ask = async (text: string) => {
  const q = await s.quoteFor({ from: 'Pat <pat@buyer.test>', subject: `RFQ ${crypto.randomUUID()}`, body: `Please quote:\n\n10 ea ${text}` });
  return { ...q, line: q.version.lines[0] };
};

beforeAll(async () => {
  s = await startStack();
  await s.api('patch', '/v1/settings', { verticalPack: 'general' }).expect(200);
  await s.importCatalog(['sku,name,base_uom,list_price', ...ITEMS.map(([sku, name]) => `${sku},"${name}",EA,1.00`)].join('\n'));
  await s.addCustomer({ erpId: 'C-1', name: 'Buyer', domain: 'buyer.test' });
  const llm = s.get(LlmService);
  const real = llm.run.bind(llm);
  vi.spyOn(llm, 'run').mockImplementation(async (task: any, input: any, opts: any) => {
    if (task !== 'rerank' || !answer) return real(task, input, opts);
    seen.push(...input.lines);
    const results = input.lines.map((l: any) => ({ lineNo: l.lineNo, orderedIds: [], conflicts: [], proof: [], alsoFits: [], ask: [], ...answer!(l) }));
    return { output: { results }, provider: 'test', model: 'test', promptVersion: 'v1', latencyMs: 1, costUsd: '0', outcome: 'ok' } as never;
  });
}, 180_000);
afterAll(() => s?.close());

describe('parts knowledge', () => {
  it('offers an item that buyers call by another name of the shared list, and asks', async () => {
    const { line } = await ask('55 gallon garbage bags, black');
    expect(line.catalog_item_id).toBeNull();
    expect(line.alternatives[0].sku).toBe('TB-55');
    expect(line.match_reason ?? JSON.stringify(line)).toContain('“garbage bag” means “can liner”');
  });

  it('fills it in when the model names the same item', async () => {
    answer = names('TB-55');
    const { line } = await ask('black garbage bags, 55 gallon');
    answer = null;
    expect(line.catalog_item_id).toBe(await itemId('TB-55'));
    expect(JSON.stringify(line.match_evidence)).toContain('can liner');
  });

  it('never takes two things for the one that has both names', async () => {
    answer = names('TB-55');
    expect((await ask('55 gallon trash can with liner, black')).line.catalog_item_id).toBeNull();
    answer = null;
  });

  it('leaves it to a person once the entry is switched off', async () => {
    answer = names('TB-55');
    const { items } = (await s.api('get', '/v1/knowledge/shared?q=garbage+bag').expect(200)).body;
    const entry = items.find((i: any) => i.wordings.includes('garbage bag'));
    await s.api('post', '/v1/knowledge/shared', { key: entry.key, on: false }).expect(200);
    expect((await view()).shared.off).toBe(1);
    expect((await ask('55 gallon garbage bags in black')).line.catalog_item_id).toBeNull();
    await s.api('post', '/v1/knowledge/shared', { key: entry.key, on: true }).expect(200);
    expect((await ask('55 gallon garbage bags of black')).line.catalog_item_id).not.toBeNull();
    answer = null;
    await s.api('post', '/v1/knowledge/shared', { key: 'nothing like it', on: false }).expect(404);
  });

  it('takes the words of the company as proof of what the model names', async () => {
    answer = names('WD-1');
    expect((await ask('red doohickey')).line.catalog_item_id).toBeNull();
    await add(['Flanged Sprocket Widget', 'doohickey']);
    expect((await ask('doohickey, red')).line.catalog_item_id).toBe(await itemId('WD-1'));
    const { own } = await view();
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ wordings: ['Flanged Sprocket Widget', 'doohickey'], source: 'person', unclear: [] });
    await s.api('patch', `/v1/knowledge/terms/${own[0].id}`, { wordings: ['Flanged Sprocket Widget', 'thingamajig'] }).expect(200);
    expect((await ask('doohickey - red')).line.catalog_item_id).toBeNull();
    await s.api('delete', `/v1/knowledge/terms/${own[0].id}`).expect(200);
    expect((await view()).own).toEqual([]);
    answer = null;
  });

  it('says why an entry cannot be', async () => {
    expect((await add(['blue tape', 'red tape'], 400)).body.error.message).toContain('two different things');
    expect((await add(['5', 'five'], 400)).body.error.message).toContain('too short');
    expect((await add(['bolt', 'Bolts'], 400)).body.error.message).toContain('at least two');
    await add(['aaa thing', 'bbb thing']);
    await add(['BBB things', 'aaa thing'], 409);
  });

  it('reads and gives back a file', async () => {
    const long = Array.from({ length: 21 }, (_, i) => `many names ${i}`).join(',');
    const file = `Our name,Also called,Also called\nHex Widget,six sided widget,hx wdgt\nred cap,blue cap\nsolo\nOne thing,other thing\n${long}\n`;
    const r = (await s.api('post', '/v1/knowledge/file', { name: 'terms.csv', content: base64(file) }).expect(201)).body;
    expect(r).toMatchObject({ added: 2, already: 0, problemCount: 3 });
    expect(r.problems.map((p: any) => p.row)).toEqual([3, 4, 6]);
    expect(r.problems[2].message).toContain('can have 20 wordings');
    expect((await s.api('post', '/v1/knowledge/file', { name: 'terms.csv', content: base64(file) }).expect(201)).body).toMatchObject({ added: 0, already: 2 });
    expect((await s.api('get', '/v1/knowledge/export').expect(200)).text).toContain('Hex Widget,six sided widget,hx wdgt\n');
  });

  it('suggests a pair once two approved quotes agree, and uses it once a person does', async () => {
    const said = (l: any) => {
      const c = l.candidates.find((x: any) => x.sku === 'WD-1');
      return c ? { orderedIds: [c.idShort], pick: c.idShort, proof: [{ buyer: 'whatsit', item: 'Flanged Sprocket Widget' }] } : {};
    };
    const approve = async (text: string) => {
      answer = said;
      const { quote, version, line } = await ask(text);
      answer = null;
      expect(line.catalog_item_id).toBeNull();
      expect(line.alternatives[0].sku).toBe('WD-1');
      const picked = await s.api('post', `/v1/quotes/${quote.id}/lines/${line.id}/swap`, { rowVersion: version.row_version, catalogItemId: line.alternatives[0].catalogItemId });
      expect(picked.body.error).toBeUndefined();
      const done = await s.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: picked.body.version.row_version });
      expect(done.body.error).toBeUndefined();
    };
    // Different words around it, since the very same wording would be remembered for this customer.
    await approve('red whatsit');
    expect((await view()).suggested).toEqual([]);
    await approve('whatsit red');
    const [found] = (await view()).suggested;
    expect(found).toMatchObject({ wordings: ['Flanged Sprocket Widget', 'whatsit'], quotes: 2, example: { sku: 'WD-1' } });
    await s.api('patch', `/v1/knowledge/terms/${found.id}`, { accept: true }).expect(200);
    expect((await view()).suggested).toEqual([]);
    answer = said;
    expect((await ask('please quote red whatsit')).line.catalog_item_id).toBe(await itemId('WD-1'));
    answer = null;
  });

  it('tells the model what the words can mean and how buyers wrote an item before', async () => {
    seen = [];
    answer = () => ({});
    await ask('whatsit with garbage bag holder');
    answer = null;
    expect(seen[0].terms).toEqual(expect.arrayContaining([expect.stringContaining('whatsit = Flanged Sprocket Widget'), expect.stringContaining('garbage bag = trash bag')]));
    expect(seen[0].candidates.find((c: any) => c.sku === 'WD-1').askedAs).toContain('red whatsit');
  });

  it('forgets what came from the quotes of a customer, and keeps what a person agreed to', async () => {
    const tenancy = s.get(TenancyService);
    const all = () => tenancy.withTenant(TENANT, (tx) => tx.knowledgeTerm.findMany({ where: { source: 'quotes' } }));
    const [agreed] = await all();
    expect(agreed!.quotes.length).toBeGreaterThan(0);
    const suggest = (name: string) => tenancy.withTenant(TENANT, (tx) => tx.knowledgeTerm.create({ data: { tenant_id: TENANT, wordings: ['Flanged Sprocket Widget', name], fingerprint: name, status: 'suggested', source: 'quotes', quotes: agreed!.quotes } }));
    await suggest('gizmo');
    const customer = await tenancy.withTenant(TENANT, (tx) => tx.customer.findFirstOrThrow({ where: { name: 'Buyer' } }));
    await s.api('delete', `/v1/customers/${customer.id}/memory`).expect(200);
    expect(await all()).toEqual([expect.objectContaining({ id: agreed!.id, status: 'active', quotes: [], example: null })]);
    await suggest('gadget');
    await s.api('delete', '/v1/learning').expect(200);
    expect((await all()).map((t) => t.id)).toEqual([agreed!.id]);
  });

  it('keeps the words of one company from another', async () => {
    const rows = await s.get(TenancyService).withTenant('99999999-9999-4999-8999-999999999999', (tx) => tx.knowledgeTerm.findMany());
    expect(rows).toEqual([]);
  });
});
