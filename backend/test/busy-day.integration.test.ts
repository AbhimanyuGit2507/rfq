import crypto from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IntakeService } from '../src/modules/intake/intake.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

const SIZES = ['1/4-20', '5/16-18', '3/8-16', '1/2-13', '5/8-11', '3/4-10'];
const NAMES = SIZES.flatMap((s) => [1, 2, 3, 4].map((l) => `Hex Bolt ${s} x ${l} 304 Stainless Steel`));
const CATALOG = ['sku,name,base_uom,list_price,standard_cost', ...NAMES.map((n, i) => `B-${i},${n},EA,1.50,0.70`)].join('\n');

let stack: Stack;
let tenancy: TenancyService;
beforeAll(async () => {
  stack = await startStack();
  tenancy = stack.get<TenancyService>(TenancyService);
  await stack.importCatalog(CATALOG);
  await stack.addCustomer({ erpId: 'C-1', name: 'BuyerCo', domain: 'buyerco.test' });
});
afterAll(async () => {
  await stack?.close();
});

const listOf = (names: string[]) => `Please quote\n${names.map((n, i) => `${(i + 1) * 10} ea ${n}`).join('\n')}\n`;

it('approves several quotes for the same items at the same moment', async () => {
  const quotes = [];
  for (let i = 0; i < 6; i++) {
    quotes.push(await stack.quoteFor({ from: 'Pat <pat@buyerco.test>', subject: `RFQ ${i}`, body: listOf(i % 2 ? [...NAMES].reverse() : NAMES) }));
  }
  const done = await Promise.all(quotes.map((q) => stack.api('post', `/v1/quotes/${q.quote.id}/submit`, { rowVersion: q.version.row_version })));
  expect(done.map((r) => r.status)).toEqual(quotes.map(() => 201));
}, 60_000);

it("does not make one distributor wait for another one's pile of mail", async () => {
  const other = crypto.randomUUID();
  const mailbox = crypto.randomUUID();
  const intake = 'other@in.test.local';
  const platform = stack.get<PlatformService>(PlatformService);
  await platform.createTenant({ id: other, slug: 'other', name: 'Other' });
  await tenancy.withTenant(other, async (tx) => {
    await tx.tenantSettings.create({ data: { tenant_id: other } });
    await tx.mailbox.create({ data: { id: mailbox, tenant_id: other, kind: 'redirect', display_address: 'q@other.test', intake_address: intake } });
  });
  await platform.registerIntakeRoute(intake, other, mailbox, true);
  const drafted = (tenant: string) => tenancy.withTenant(tenant, (tx) => tx.rfq.count({ where: { drafted_at: { not: null } } }));

  const PILE = 60;
  await Promise.all(Array.from({ length: PILE }, (_, i) => stack.deliver({ from: 'Pat <pat@buyerco.test>', subject: `Pile ${i}`, body: listOf(NAMES.slice(i % 10, (i % 10) + 12)) })));
  const rawMime = Buffer.from(`From: sam@else.test\r\nTo: q@other.test\r\nSubject: One\r\nMessage-ID: <one@else.test>\r\n\r\n5 ea hex nut`);
  await stack.get<IntakeService>(IntakeService).handleInboundWebhook({ recipient: intake, rawMime, requestId: 'r' });
  const before = await drafted(TENANT);
  expect(before).toBeLessThan(PILE / 2);

  while ((await drafted(other)) === 0) await new Promise((r) => setTimeout(r, 50));
  expect((await drafted(TENANT)) - before).toBeLessThan(PILE / 2);
}, 60_000);
