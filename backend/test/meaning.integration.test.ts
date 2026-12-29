import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AssistantTools } from '../src/modules/assistant/tools.js';
import { MeaningService } from '../src/modules/catalog/meaning.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { SidecarClient } from '../src/modules/understanding/sidecar.client.js';
import { startStack, TENANT, type Stack } from './harness.js';

/** Items that share no word with the way buyers ask for them, among others that do. */
const ITEMS = [
  ['TB-55', 'Can Liner, Black, 55 Gallon, 100/Case'], ['TB-33', 'Can Liner, White, 33 Gallon, 150/Case'],
  ['EP-1', 'Hearing Protection Plugs, Foam, Uncorded, 200 Pairs'], ['GB-1', 'Garbage Disposal, 1/2 HP'],
  ['BG-1', 'Bags, Paper, Kraft, 12 lb'], ['SF-1', 'Safety Glasses, Clear Lens'], ['MO-1', 'Mop Head, Cotton, 24 oz'],
];

let s: Stack;
let meanings: MeaningService;
const allRead = async () => {
  for (let i = 0; i < 60; i++) {
    const { items, read } = await meanings.progress(TENANT);
    if (items > 0 && items === read) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('The meaning of the items was not read');
};
const found = async (q: string) => ((await s.api('get', `/v1/catalog/search?q=${encodeURIComponent(q)}`).expect(200)).body.items as Array<{ sku: string }>).map((i) => i.sku);

beforeAll(async () => {
  s = await startStack();
  meanings = s.get(MeaningService);
  await s.api('patch', '/v1/settings', { verticalPack: 'general' }).expect(200);
  await s.importCatalog(['Item Number,Description,U/M,Price', ...ITEMS.map(([sku, name]) => `${sku},"${name}",EA,1.00`)].join('\n'));
  await allRead();
}, 180_000);
afterAll(() => s?.close());

describe('search by meaning', () => {
  it('finds an item that shares no word with the line, before those that do', async () => {
    expect((await found('garbage bags')).slice(0, 2).sort()).toEqual(['TB-33', 'TB-55']);
    expect((await found('ear plugs'))[0]).toBe('EP-1');
  });

  it('offers it on a quote, and does not fill it in', async () => {
    await s.addCustomer({ erpId: 'C-1', name: 'Buyer', domain: 'buyer.test' });
    const { version } = await s.quoteFor({ from: 'Pat <pat@buyer.test>', subject: 'RFQ', body: 'Please quote:\n\n10 garbage bags 55 gallon black' });
    expect(version.lines[0].catalog_item_id).toBeNull();
    expect(version.lines[0].alternatives[0].sku).toBe('TB-55');
  });

  it('reads an item again when it gets another name', async () => {
    const id = ((await s.api('get', '/v1/catalog/search?q=GB-1').expect(200)).body.items as Array<{ id: string }>)[0]!.id;
    await s.api('patch', `/v1/catalog/items/${id}`, { name: 'Umbrella, Folding, Navy' }).expect(200);
    for (let i = 0; i < 40 && (await found('rain protection'))[0] !== 'GB-1'; i++) await new Promise((r) => setTimeout(r, 500));
    expect((await found('rain protection'))[0]).toBe('GB-1');
  });

  it('finds the passage of a document that answers a question in other words', async () => {
    await s.api('post', '/v1/assistant/documents', { title: 'Returns', content: 'Goods may be sent back within 30 days if unopened.' }).expect(201);
    await s.api('post', '/v1/assistant/documents', { title: 'Freight', content: 'Orders over 500 dollars ship at no charge.' }).expect(201);
    await meanings.readDocuments(TENANT);
    const tool = s.get(AssistantTools).all.find((t) => t.name === 'search_documents')!;
    const ask = async (text: string) => ((await tool.run({ tenantId: TENANT } as never, { text })).data as { passages: Array<{ title: string }> }).passages[0]!.title;
    expect(await ask('what is the refund period')).toBe('Returns');
    expect(await ask('when is delivery free')).toBe('Freight');
  });

  it('waits until nearly all items are read, so that those are not preferred to the others', async () => {
    const service = s.get(MeaningService);
    const [near] = await service.ofLines(['garbage bags']);
    const nearest = () => s.get(TenancyService).withTenant(TENANT, (tx) => service.nearest(tx, TENANT, near!));
    expect((await nearest()).length).toBe(ITEMS.length);
    const setActive = (on: boolean) => s.get(TenancyService).withTenant(TENANT, (tx) => tx.catalogItem.updateMany({ where: { sku: 'MO-1' }, data: { is_active: on } }));
    await setActive(false);
    expect((await nearest()).length).toBe(ITEMS.length - 1);
    await setActive(true);
    await s.get(TenancyService).withTenant(TENANT, (tx) => tx.$executeRaw`DELETE FROM public.catalog_item_meanings WHERE catalog_item_id IN (SELECT id FROM public.catalog_items ORDER BY sku LIMIT 3)`);
    (service as unknown as { readiness: Map<string, unknown> }).readiness.clear();
    expect(await nearest()).toEqual([]);
    while (await service.readSome(TENANT));
    (service as unknown as { readiness: Map<string, unknown> }).readiness.clear();
    expect((await nearest()).length).toBe(ITEMS.length);
  });

  it('keeps the meanings of one company from another', async () => {
    const other = '99999999-9999-4999-8999-999999999999';
    const rows = await s.get(TenancyService).withTenant(other, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM public.catalog_item_meanings`);
    expect(rows).toEqual([]);
  });

  it('searches by the words alone while the service is away', async () => {
    const sidecar = s.get(SidecarClient);
    const real = sidecar.meaning.bind(sidecar);
    sidecar.meaning = () => Promise.reject(new Error('away'));
    try {
      expect((await found('can liner black'))[0]).toBe('TB-55');
    } finally {
      sidecar.meaning = real;
    }
  });
});
