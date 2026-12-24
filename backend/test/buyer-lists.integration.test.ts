import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

/** Shapes seen in real public bid lists, with made-up items. */
let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) =>
    tx.tenantSettings.update({ where: { tenant_id: TENANT }, data: { vertical_pack: 'pvf' } }),
  );
  await stack.importCatalog(
    [
      'sku,name,mpn,brand,base_uom,list_price',
      'T-86,"Tees 8"" x 6"" MJ 3B",058588,Ridge Union,EA,10',
      'T-88,"Tees 8"" x 8"" MJ 3B",058601,Ridge Union,EA,12',
      'S-86,"Sleeves 8"" x 6"" MJ 3B",058777,Ridge Union,EA,14',
      'X-01,"Gate valve 2"" brass",058601,Other Maker,EA,30',
    ].join('\n'),
  );
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

const quote = async (subject: string, content: string) => {
  const { version } = await stack.quoteFor({
    from: 'Pat <pat@buyerco.test>', subject, body: `Please quote the attached list. ${subject}`, attachments: [{ name: 'list.csv', content }],
  });
  return version.lines.map((l: any) => ({ sku: l.catalog_item_id ? l.sku_snapshot : null, qty: Number(l.qty), first: l.alternatives?.[0]?.sku, reason: l.match_reason }));
};

it('reads the catalog with the words of the trade the workspace is set to', async () => {
  const items = await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) => tx.catalogItem.findMany({ where: { sku: 'X-01' } }));
  expect(items[0]!.specs).toMatchObject({ nominal_size: 'nps 2', material: 'brass' });
});

it('gives each line the heading it stands under, and quotes no headings', async () => {
  const lines = await quote('RFQ headings', ['Item,Description,Qty', 'GROUP 1: TEES,,', '1,"8"" x 6"" MJ 3B",5', 'Item,Description,Qty', 'GROUP 2: SLEEVES,,', '2,"8"" x 6"" MJ 3B",7'].join('\n'));
  expect(lines.map((l: any) => [l.sku ?? l.first, l.qty])).toEqual([['T-86', 5], ['S-86', 7]]);
});

it('finds an item by maker and part number written together', async () => {
  const lines = await quote('RFQ maker numbers', ['Description,Part Number,Qty', '"8"" x 8""",RIDGE UNION 058601,5', '"8"" x 8""",Unknown Maker 058601,5'].join('\n'));
  expect(lines[0]).toMatchObject({ sku: 'T-88' });
  expect(lines[1].sku).toBeNull();
});

it('fills in a line that is word for word an item, but not beside a part number nobody knows', async () => {
  const lines = await quote('RFQ same words', ['Description,Part Number,Qty', '"Tees 8"" x 8"" MJ 3B",,5', '"Tees 8"" x 8"" MJ 3B",ZZ-999,5'].join('\n'));
  expect(lines[0]).toMatchObject({ sku: 'T-88', reason: 'The buyer wrote exactly what the item is called' });
  expect(lines[1]).toMatchObject({ sku: null, first: 'T-88' });
});
