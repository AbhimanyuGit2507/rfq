import { afterAll, beforeAll, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

/** A distributor stocks tens of thousands of items and writes long names. */
const KINDS = ['Pipe nipple', 'Reducing coupling', 'Threaded elbow', 'Union tee', 'Ball valve', 'Gate valve', 'Hose clamp', 'Safety glove', 'Cable tie', 'Light fixture'];
const MAKERS = ['Ridge Union', 'Harbor Works', 'North Mill', 'Delta Forge'];
const WORDS = ['for general industrial use', 'indoor and outdoor rated', 'corrosion resistant finish', 'contractor pack with hardware'];
const nameOf = (i: number) => `${MAKERS[i % 4]} ${KINDS[i % 10]} model ${10_000 + i} ${(i % 48) + 1} in x ${(i % 7) + 2} in, ${WORDS[i % 4]}, series ${i % 97}`;
const file = (from: number, to: number) =>
  ['sku,name,mpn,brand,base_uom,list_price,standard_cost', ...Array.from({ length: to - from }, (_, k) => `L-${from + k},"${nameOf(from + k)}",M${from + k},${MAKERS[(from + k) % 4]},EA,5.00,3.00`)].join('\n');

const SIZE = 20_000;
let stack: Stack;
const active = () => stack.get<TenancyService>(TenancyService).withTenant(TENANT, (tx) => tx.catalogItem.count({ where: { is_active: true } }));

beforeAll(async () => {
  stack = await startStack();
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

it('imports a catalog of 20,000 items, three at a time, while everyone else goes on working', async () => {
  let [last, longest] = [performance.now(), 0];
  const beat = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 10);
  await Promise.all([1, 2, 3].map(() => stack.importCatalog(file(0, SIZE))));
  clearInterval(beat);
  expect(await active()).toBe(SIZE);
  // This one process also answers everybody's clicks. Reading the uploaded file is the longest it is busy.
  expect(longest).toBeLessThan(1_000);
}, 120_000);

it('quotes a long request against it', async () => {
  const wanted = Array.from({ length: 60 }, (_, k) => k * 331 + 7);
  const { version } = await stack.quoteFor(
    {
      from: 'Pat <pat@buyerco.test>', subject: 'RFQ long list', body: 'Please quote the attached list.',
      attachments: [{ name: 'list.csv', content: ['Description,Qty', ...wanted.map((i) => `"${nameOf(i)}",3`)].join('\n') }],
    },
    90_000,
  );
  expect(version.lines.map((l: any) => (l.catalog_item_id ? l.sku_snapshot : null))).toEqual(wanted.map((i) => `L-${i}`));
}, 120_000);

it('approves a quote while the catalog is loaded again', async () => {
  const { quote, version } = await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: 'RFQ meanwhile', body: `Please quote\n3 ea ${nameOf(7)}\n` });
  const loading = stack.importCatalog(file(0, SIZE)).then(() => 'loaded');
  await new Promise((r) => setTimeout(r, 6_000));
  const approving = stack.api('post', `/v1/quotes/${quote.id}/submit`, { rowVersion: version.row_version }).then((r) => r.status);
  expect(await Promise.race([loading, approving])).toBe(201);
  await loading;
}, 120_000);

it('keeps what an admin set by hand, and hides what a new full file leaves out', async () => {
  const tenancy = stack.get<TenancyService>(TenancyService);
  await tenancy.withTenant(TENANT, (tx) => tx.catalogItem.updateMany({ where: { sku: 'L-3' }, data: { specs_overrides: { finish: 'zinc' } } }));
  await stack.importCatalog(file(0, 40).replace('EA,5.00', 'EA,6.50'));
  const [first, third, gone] = await tenancy.withTenant(TENANT, (tx) =>
    Promise.all(['L-0', 'L-3', 'L-50'].map((sku) => tx.catalogItem.findFirst({ where: { sku } }))),
  );
  expect(Number(first!.list_price)).toBe(6.5);
  expect(third!.specs_overrides).toEqual({ finish: 'zinc' });
  expect(gone!.is_active).toBe(false);
  expect(await active()).toBe(40);
}, 60_000);
