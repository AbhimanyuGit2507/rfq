import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Stack, startStack } from './harness.js';

let s: Stack;
const csv = (...rows: string[]) => Buffer.from(rows.join('\n')).toString('base64');
const send = (kind: string, content: string, more: object = {}, status = 201) =>
  s.api('post', '/v1/lists', { kind, name: 'list.csv', content, save: true, ...more }).expect(status);

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(
    ['sku,name,description,mpn,base_uom,list_price,standard_cost,uom_2,factor_2',
      'HB-1,Hex Bolt 1/2-13 x 2 304 SS,,RU-778,EA,2.00,0.90,C,100',
      'HB-2,Hex Bolt 3/8-16 x 1 316 SS,,,EA,1.00,0.40,,'].join('\n'),
  );
});
afterAll(() => s?.close());

it('checks a customer list without saving it, then saves it and updates it', async () => {
  const list = csv('Cust #,Customer Name,Email,Price Level', 'C-1,Acme Supply,pat@acme.test,Contractor', 'C-2,,x@y.test,');
  const check = (await send('customers', list, { save: false })).body;
  expect(check).toMatchObject({ saved: null, ready: 1, columns: { number: 0, name: 1, email: 2 }, problemCount: 1 });
  expect((await s.api('get', '/v1/customers').expect(200)).body.items).toHaveLength(0);

  expect((await send('customers', list)).body.saved).toEqual({ added: 1, updated: 0 });
  // A column that is not in the file leaves what is known alone.
  expect((await send('customers', csv('Customer number,Name', 'C-1,Acme Supply Inc'))).body.saved).toEqual({ added: 0, updated: 1 });
  const [acme] = (await s.api('get', '/v1/customers').expect(200)).body.items;
  expect(acme).toMatchObject({ name: 'Acme Supply Inc', email_domains: ['acme.test'], price_level: 'Contractor' });
  const { customer } = (await s.api('get', `/v1/customers/${acme.id}`).expect(200)).body;
  expect(customer.contacts.map((c: any) => c.email_norm)).toEqual(['pat@acme.test']);
});

it('quotes with the prices, breaks and part numbers of the lists', async () => {
  const prices = (await send('prices', csv('Customer,Item,Min Qty,Price,UOM', 'C-1,HB-1,1,1.50,EA', 'C-1,HB-1,100,1.20,EA', 'C-1,NOPE,,1,EA', 'C-9,HB-1,,1,EA', 'C-1,HB-2,,5,PALLET', ',HB-2,,0.80,EA'))).body;
  expect(prices).toMatchObject({ saved: { added: 2, updated: 0 }, problemCount: 3 });
  expect(prices.problems.map((p: any) => p.message).join(' ')).toMatch(/NOPE.*C-9.*PALLET/);
  await send('part_numbers', csv('Customer,Customer Part Number,Our Item', 'C-1,ACM-77,RU-778'));

  const list = Buffer.from('Part Number,Description,Qty,UOM\nACM-77,,150,EA\nHB-2,,3,EA\n').toString();
  const { version } = await s.quoteFor({ from: 'Pat <pat@acme.test>', subject: 'RFQ', body: 'Please quote the attached list.', attachments: [{ name: 'l.csv', content: list }] });
  expect(version.lines.map((l: any) => [l.sku_snapshot, Number(l.unit_price)])).toEqual([['HB-1', 1.2], ['HB-2', 0.8]]);

  // A newer file replaces that customer's prices and leaves everyone else's.
  await send('prices', csv('Customer,Item,Price', 'C-1,HB-1,1.30', 'C-1,HB-2,0.70'));
  const newer = csv('Customer,Item,Price', 'C-1,HB-1,1.40');
  // Said before anything is saved: a short file would otherwise quietly end the prices it leaves out.
  expect((await send('prices', newer, { save: false })).body.notes).toEqual([expect.stringMatching(/^1 price from an earlier file is not in this one/)]);
  const again = (await send('prices', newer)).body;
  expect(again.saved).toEqual({ added: 0, updated: 1, removed: 1 });
  const rules = (await s.api('get', '/v1/price-rules').expect(200)).body;
  expect(rules.fromFile).toBe(2);
});

/** Two customers, X-1 and X-2, in one sheet. */
const EXCEL =
  'UEsDBBQAAAAIAI1rmF07LGFj1gAAAPEBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbK2Rv07DMBDGXyXyWtVXMXRATRdghQ68wOFcGiu2z/JdS3h7nFAYUIGFybK/P79P8u75LZM0UwxJWjOo5lsAcQNFFMuZUlV6LhG1XssRMroRjwQ3m80WHCelpGudO8x+d089noI2D1N9Fs+pNYWCmObuwzizWoM5B+9Qqw7n1H2jrC8EW5OLRwafZVUNBq4SZuVnwCX3dKZSfEfNAYs+YqwumAK8chlfmEf7e8mVldz33lHH7hRrxEouhJ0MRBqDXU4b0afV3/zFLCD/vOGr+nMCLD+9fwdQSwMEFAAAAAgAjWuYXX8RKBaIAAAA7gAAAAsAAABfcmVscy8ucmVsc43PPQ4CIRAF4KtsOMDOamFhgMrG1ngBxOEn/AwBjOvtpVyNheXkvXwvwy8YVfeUm/OlTWuKuQnmei9HgKYdJtVmKphHYqgm1cdZLRSlg7II+2U5QN0aTPKtOZ3vgtUdm66vgv/IZIzXeCL9SJj7j4GvxpBVtdgFWyM8qYYbUZgHykBy+HhPvgFQSwMEFAAAAAgAjWuYXVgrPVaIAAAA6gAAABoAAAB4bC9fcmVscy93b3JrYm9vay54bWwucmVsc43PPQoCMRAF4KuEHGBntbCQJJWNrXiBECc/7OaHzIh6e1PJChaW8x58j1EXXC2nWiimRuKZ10JaRuZ2BCAXMVuaasMyGl97tjzOHqBZt9iAsJ/nA/StIY3amuJ807LvpLi+Gv4jV++Tw1N194yFfwzAo/aFIiIP1PaArOUnIqBpgBKMgq/XzBtQSwMEFAAAAAgAjWuYXSTJWy6NAAAA3QAAAA8AAAB4bC93b3JrYm9vay54bWyNj0EOgkAMRa8y6QEsuHBBgMTEjccYoTgT6HTSjtHjS0D2rtqX//Oatm/R+SEyuw8vyToIpeQG0YZA7O0kmdKaTKLsy4r6RMtKfrRAVHjBc1VdkH1MsBsa/cch0xQHusnwYkpllygtvkRJFmI26Nvtgv2mS56pgyu4De9jBzU4beK6aA3Yt3j08Xip/wJQSwMEFAAAAAgAjWuYXTZ/DUm6AAAAzAEAABMAAAB4bC93b3Jrc2hlZXRzL3MueG1sfZFBC8IwDIX/Suld4zbwIF1Bp9dddvFaanXDtR1tZPv5dkOKwuoteXkvHyRstO7pW6WQTLo3vqQt4nAA8LJVWvitHZQJk7t1WmBo3QP84JS4LSHdQ77b7UGLzlDOFu0sUHDm7EhcSbOgyrk4ZpRgSTvTd0Y16ILeec6QVy+PpLYMkDOYJZCfyCkVqYVWv34IuMjMIzNPLLhusjVeyn6ZpOpJZf8wi8gsksx8jZmyN8tP1pnwdWeID+RvUEsBAhQDFAAAAAgAjWuYXTssYWPWAAAA8QEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAMUAAAACACNa5hdfxEoFogAAADuAAAACwAAAAAAAAAAAAAAgAEHAQAAX3JlbHMvLnJlbHNQSwECFAMUAAAACACNa5hdWCs9VogAAADqAAAAGgAAAAAAAAAAAAAAgAG4AQAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHNQSwECFAMUAAAACACNa5hdJMlbLo0AAADdAAAADwAAAAAAAAAAAAAAgAF4AgAAeGwvd29ya2Jvb2sueG1sUEsBAhQDFAAAAAgAjWuYXTZ/DUm6AAAAzAEAABMAAAAAAAAAAAAAAIABMgMAAHhsL3dvcmtzaGVldHMvcy54bWxQSwUGAAAAAAUABQBAAQAAHQQAAAAA';

it('reads an Excel file, and refuses what it cannot read', async () => {
  const read = (await s.api('post', '/v1/lists', { kind: 'customers', name: 'Customers.XLSX', content: EXCEL, save: true }).expect(201)).body;
  expect(read).toMatchObject({ headers: ['Cust No', 'Name'], saved: { added: 2, updated: 0 } });
  await s.api('post', '/v1/lists', { kind: 'customers', name: 'broken.xlsx', content: 'AAAA', save: false }).expect(400);
  expect((await send('customers', csv('Name', 'Acme'), { save: false })).body.missing).toEqual(['Customer number']);
  await send('customers', csv('Name', 'Acme'), {}, 400);
  await s.api('post', '/v1/lists', { kind: 'customers', name: 'list.pdf', content: 'AAAA', save: false }).expect(400);
});

it('scores quotes sent before the platform was there, and saves nothing', async () => {
  const file = csv(
    'Quote,Customer,Customer Description,Qty,UOM,Item Quoted,Price',
    'Q-1,C-1,Hex Bolt 1/2-13 x 2 304 SS,50,EA,HB-1,1.40',
    'Q-1,C-1,Hex Bolt 3/8-16 x 1 316 SS,5,EA,HB-2,3.00',
    'Q-1,C-1,Hex Bolt 3/8-16,1,EA,HB-2,',
    'Q-1,C-1,flange gasket,1,EA,HB-2,',
    'Q-2,,Hex Bolt 1/2-13 x 2 304 SS,50,EA,GONE-1,1.40',
  );
  const { records } = (await send('past_quotes', file)).body;
  const { lines } = (await s.api('post', '/v1/reports/past-quotes', { lines: records }).expect(201)).body;
  expect(lines.map((l: any) => [l.result, l.priceDiffers])).toEqual([['same', false], ['same', true], ['offered', false], ['blank', false], ['not_in_catalog', false]]);
  expect(lines[1]).toMatchObject({ quote: 'Q-1', sentSku: 'HB-2', replaySku: 'HB-2', sentPrice: '3.00' });
  const inbox = (await s.api('get', '/v1/rfqs').expect(200)).body.items;
  expect(inbox).toHaveLength(1);
});
