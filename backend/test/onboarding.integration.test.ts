import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SetupReminders } from '../src/modules/admin/setup-reminders.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type FakeSmtp, fakeSmtp } from './fake-smtp.js';
import { type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
let smtp: FakeSmtp;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const setup = async () => (await s.api('get', '/v1/settings/setup').expect(200)).body as { steps: Array<{ id: string; done: boolean; skipped: boolean }>; example: string; reminders: boolean };
const step = async (id: string) => (await setup()).steps.find((x) => x.id === id)!;
const skip = (id: string, skipped = true) => s.api('patch', '/v1/settings/setup', { skip: { id, skipped } });

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const found = await probe();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

beforeAll(async () => {
  smtp = await fakeSmtp();
  s = await startStack({ SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`, MAIL_FROM: 'Counterdesk <hello@counterdesk.test>' });
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

describe('steps an admin does not need', () => {
  it('can be left out and taken back, except what every quote needs', async () => {
    await skip('email').expect(200);
    expect(await step('email')).toMatchObject({ done: false, skipped: true });
    await skip('email', false).expect(200);
    expect(await step('email')).toMatchObject({ skipped: false });
    await skip('catalog').expect(400);
    await skip('team').expect(400);
    await skip('nonsense').expect(400);
  });
});

describe('reminders', () => {
  const start = new Date('2027-01-04T15:30:00Z'); // A Monday morning in New York
  const day = (n: number) => new Date(start.getTime() + n * 86_400_000);
  const run = (now: Date) => s.get(SetupReminders).runFor(TENANT, now);
  const sent = () => smtp.mails.filter((m) => /next step/i.test(m)).length;

  it('come twice at most, on a working day, and name the next step', async () => {
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { created_at: start, branding: {} } }));
    await run(day(1));
    expect(sent()).toBe(0);
    await run(day(2));
    expect(sent()).toBe(1);
    expect(smtp.mails.find((m) => /next step/i.test(m))).toMatch(/\nTo: admin@acme\.test[^]*\/onboarding/);
    await run(day(3));
    expect(sent()).toBe(1);
    // The sixth and seventh day are a weekend.
    await run(day(5));
    expect(sent()).toBe(1);
    await run(day(7));
    expect(sent()).toBe(2);
    await run(day(15));
    expect(sent()).toBe(2);
  });

  it('leave days between the two, also when the first one came late', async () => {
    await inTenant((tx) => tx.$executeRaw`UPDATE tenant_settings SET onboarding = '{}'`);
    await run(day(9));
    expect(sent()).toBe(3);
    await run(new Date(day(9).getTime() + 3_600_000));
    await run(day(10));
    expect(sent()).toBe(3);
    await run(day(14));
    expect(sent()).toBe(4);
  });

  it('do not come when they are turned off, and not to a workspace that is older', async () => {
    await inTenant((tx) => tx.$executeRaw`UPDATE tenant_settings SET onboarding = '{}'`);
    await s.api('patch', '/v1/settings/setup', { reminders: false }).expect(200);
    expect((await setup()).reminders).toBe(false);
    await run(day(2));
    await s.api('patch', '/v1/settings/setup', { reminders: true }).expect(200);
    await run(day(60));
    expect(sent()).toBe(4);
  });
});

describe('the example', () => {
  let rfqId: string;
  const start = async () => (await s.api('post', '/v1/settings/example').expect(201)).body as { rfqId: string | null };
  const draftOf = async (id: string) => {
    const rfq = await until('its draft', () => inTenant((tx) => tx.rfq.findFirst({ where: { id, status: 'drafted' } })));
    const quote = await inTenant((tx) => tx.quotation.findFirstOrThrow({ where: { rfq_id: rfq.id } }));
    const lines = (await s.api('get', `/v1/quotes/${quote.id}`).expect(200)).body.version.lines as Array<{ sku_snapshot: string | null; unit_price: string | null }>;
    return { quote, lines, priced: lines.filter((l) => l.sku_snapshot && Number(l.unit_price) > 0).length };
  };

  it.each(['pvf', 'electrical'])('fits what they sell: %s', async (pack) => {
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { vertical_pack: pack } }));
    const id = await until('the example', async () => (await start()).rfqId);
    const { lines, priced } = await draftOf(id);
    expect(lines).toHaveLength(4);
    expect(priced).toBe(3);
    await s.api('delete', '/v1/settings/example').expect(200);
    expect((await setup()).example).toBe('gone');
    expect(await inTenant((tx) => tx.catalogItem.count({ where: { is_active: true } }))).toBe(0);
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { vertical_pack: 'fasteners' } }));
  });

  it('is a priced draft within a click, and no step counts as done by it', async () => {
    rfqId = await until('the example', async () => (await start()).rfqId);
    const { quote, lines, priced } = await draftOf(rfqId);
    expect(lines).toHaveLength(4);
    // Three are clear and one asks something: that is what there is to see.
    expect(priced).toBe(3);
    expect(quote.customer_id).toBeTruthy();
    const now = await setup();
    expect(now.example).toBe('open');
    for (const id of ['catalog', 'request', 'customers']) expect(now.steps.find((x) => x.id === id)!.done).toBe(false);
    // A second click opens the same one.
    expect((await start()).rfqId).toBe(rfqId);
  });

  it('goes away by itself when their own items come in, so that no buyer is offered a made-up one', async () => {
    await s.importCatalog(['erp_item_id,sku,name,stock_uom,list_price', 'I1,HB-304,HEX BOLT 1/2-13 x 2 304 STAINLESS,EA,1.25'].join('\n'));
    const items = await inTenant((tx) => tx.catalogItem.findMany({ where: { is_active: true }, select: { sku: true } }));
    expect(items).toEqual([{ sku: 'HB-304' }]);
    expect(await inTenant((tx) => tx.customer.count({ where: { is_active: true } }))).toBe(0);
    expect((await inTenant((tx) => tx.rfq.findUniqueOrThrow({ where: { id: rfqId } }))).status).toBe('closed');
    expect((await setup()).example).toBe('gone');
    expect((await step('catalog')).done).toBe(true);
    await s.api('post', '/v1/settings/example').expect(409);
  });
});
