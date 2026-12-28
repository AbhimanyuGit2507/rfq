import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { CatalogService } from '../src/modules/catalog/catalog.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

/** A workspace starts with the rules for fasteners. Whoever sells something else says so sooner or later. */
let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
  await stack.importCatalog(
    [
      'sku,name,base_uom,list_price',
      'BV-T,"1"" Ball Valve Brass Full Port 600 WOG Threaded",EA,14.50',
      'BV-S,"1"" Ball Valve Brass Full Port 600 WOG Solder",EA,15.20',
      'G-90,"3/4"" 90 Degree Elbow Galvanized Malleable Iron Class 150",EA,1.72',
      'SO-3,"3"" Slip On Flange Class 150 Raised Face A105 Carbon Steel",EA,36',
    ].join('\n'),
  );
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

const specs = async (sku: string) =>
  (await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) => tx.catalogItem.findFirst({ where: { sku } })))!.specs as Record<string, unknown>;

it('says when the items look like another trade than the workspace is set to', async () => {
  expect((await stack.api('get', '/v1/catalog/trade')).body).toEqual({ trade: 'fasteners', looksLike: 'pvf' });
});

it('reads the items again when the trade is changed, and keeps what a person set', async () => {
  await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) =>
    tx.catalogItem.updateMany({ where: { sku: 'SO-3' }, data: { specs: { material: 'stainless', _src: { material: 'manual' } } } }),
  );
  expect(await specs('BV-T')).not.toHaveProperty('nominal_size');
  await stack.api('patch', '/v1/settings', { verticalPack: 'pvf' });
  await expect.poll(() => specs('BV-T'), { timeout: 20_000 }).toMatchObject({ product: 'ball_valve', nominal_size: 'nps 1', ends: 'threaded' });
  await expect.poll(() => specs('SO-3'), { timeout: 20_000 }).toMatchObject({ nominal_size: 'nps 3', material: 'stainless', _src: { material: 'manual' } });
  expect((await stack.api('get', '/v1/catalog/trade')).body).toEqual({ trade: 'pvf', looksLike: null });

  const { version } = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ', body: 'Please quote\n6 ea 1" brass ball valve full port 600 WOG threaded' });
  expect(version.lines[0].sku_snapshot).toBe('BV-T');
});

it('reads again what a long import saved with the words of the trade before', async () => {
  await stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) => tx.catalogItem.updateMany({ where: { sku: 'G-90' }, data: { specs: {} } }));
  await stack.get<CatalogService>(CatalogService).readAgainIfChanged(TENANT, 'pvf');
  await stack.get<CatalogService>(CatalogService).readAgainIfChanged(TENANT, 'fasteners');
  await expect.poll(() => specs('G-90'), { timeout: 20_000 }).toMatchObject({ product: 'elbow', finish: 'galvanized' });
});

it('offers the extra rules to a workspace for any products when the items are of that trade', async () => {
  await stack.api('patch', '/v1/settings', { verticalPack: 'general' }).expect(200);
  expect((await stack.api('get', '/v1/catalog/trade')).body).toEqual({ trade: 'general', looksLike: 'pvf' });
});
