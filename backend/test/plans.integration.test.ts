import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlertsService } from '../src/modules/notifications/alerts.service.js';
import { PlanNoticesService } from '../src/modules/billing/plan-notices.service.js';
import { getConfig } from '../src/common/config.js';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { ErpSyncProcessor } from '../src/modules/erp/erp-sync.processor.js';
import { FollowupsService } from '../src/modules/followups/followups.service.js';
import { LlmService } from '../src/modules/llm/llm.service.js';
import { PlanService } from '../src/modules/billing/plan.service.js';
import { WeeklyService } from '../src/modules/reports/weekly.service.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type FakeSmtp, fakeSmtp } from './fake-smtp.js';
import { type Stack, startStack, TENANT } from './harness.js';

let s: Stack;
let smtp: FakeSmtp;
const SECRET = 'whsec_test';
const http = () => request(s.app.getHttpServer());
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const days = (n: number) => new Date(Date.now() + n * 86_400_000);
const unix = (d: Date) => Math.floor(d.getTime() / 1000);

type Terms = { plan?: string; status?: string; current_period_end?: Date | null; grace_until?: Date | null; included_units?: number; monthly_price?: number };
const setPlan = (p: Terms) =>
  inTenant((tx) =>
    tx.billingSubscription.upsert({
      where: { tenant_id: TENANT },
      create: { tenant_id: TENANT, plan: 'starter', status: 'active', ...p },
      update: { plan: 'starter', status: 'active', current_period_end: null, grace_until: null, ...p },
    }),
  );
const plan = async () => (await s.api('get', '/v1/billing').expect(200)).body;
/** Events of the last hour, each a minute after the one before. */
let clock = Date.now() - 3_600_000;
const pay = (type: string, object: object, at = new Date((clock += 60_000))) => {
  const raw = JSON.stringify({ type, created: unix(at), data: { object } });
  const t = unix(new Date());
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return http().post('/v1/webhooks/billing').set('Stripe-Signature', `t=${t},v1=${'0'.repeat(64)},v1=${v1}`).set('Content-Type', 'application/json').send(raw);
};
let n = 0;
const mail = () => ({ from: 'pat@harbor.test', subject: `RFQ ${++n}`, body: `Please quote:\n${100 + n} ea 1/2-13 x 2 hex bolt 304 stainless` });

beforeAll(async () => {
  smtp = await fakeSmtp();
  s = await startStack({
    SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`,
    MAIL_FROM: 'Counterdesk <hello@counterdesk.test>',
    STRIPE_WEBHOOK_SECRET: SECRET,
    SUPPORT_EMAIL: 'help@counterdesk.test',
  });
  await s.importCatalog(['erp_item_id,sku,name,stock_uom,list_price,standard_cost', 'I1,HB-050-13-200-304,HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL,EA,1.25,0.55'].join('\n'));
});
afterAll(async () => {
  await s?.close();
  smtp?.close();
});

describe('a plan', () => {
  it('counts each quoted request once, also when it is read again', async () => {
    await setPlan({ plan: 'starter', included_units: 1, monthly_price: 1250 });
    const { rfq } = await s.quoteFor(mail());
    expect(await plan()).toMatchObject({ plan: 'starter', name: 'Starter', state: 'running', included: 1, used: 1, extraCharge: 0, monthlyPrice: 1250, support: 'help@counterdesk.test' });
    const id = rfq.rfq?.id ?? rfq.id;
    await s.api('post', `/v1/admin/rfqs/${id}/replay`, { fromStage: 'understand.classify' }).expect(201);
    for (let i = 0; i < 100; i++) {
      const r = (await s.api('get', `/v1/rfqs/${id}`).expect(200)).body;
      if (r.rfq?.status === 'drafted' || r.status === 'drafted') break;
      await new Promise((ok) => setTimeout(ok, 200));
    }
    expect((await plan()).used).toBe(1);
    await s.quoteFor(mail());
    expect(await plan()).toMatchObject({ used: 2, extra: 1, extraCharge: 1.25 });
  });

  it('that ran out leaves everything readable and nothing changeable, and keeps the mail that comes in', async () => {
    await setPlan({ current_period_end: days(-13) });
    expect((await plan()).state).toBe('overdue');
    await s.api('patch', '/v1/settings', { quoteValidityDays: 21 }).expect(200);

    await setPlan({ current_period_end: days(-15) });
    expect((await plan()).state).toBe('ended');
    const no = await s.api('patch', '/v1/settings', { quoteValidityDays: 30 }).expect(403);
    expect(no.body.error.message).toMatch(/plan has ended/);
    await s.api('get', '/v1/rfqs').expect(200);
    expect((await s.api('get', '/v1/auth/me').expect(200)).body.plan.state).toBe('ended');
    // Taking the data along, and anything about one's own sign-in, stays possible.
    await s.api('post', '/v1/exports').expect(201);
    await s.api('patch', '/v1/auth/me', { name: 'Admin' }).expect(200);
    const quote = await inTenant((tx) => tx.quotation.findFirstOrThrow());
    const nobody = crypto.randomUUID();
    for (const [method, url, body] of [
      ['post', `/v1/quotes/${quote.id}/render`, {}],
      ['post', `/v1/users/${nobody}/password-link`, {}],
      ['post', `/v1/users/${nobody}/two-step/reset`, { password: 'x' }],
      ['post', `/v1/users/${nobody}/hand-over`, { to: null }],
      ['delete', `/v1/users/${nobody}`, undefined],
      ['delete', '/v1/mail', undefined],
    ] as const) {
      const res = await s.api(method, url, body);
      expect(JSON.stringify(res.body), url).not.toMatch(/plan has ended/);
      expect(res.body.error?.message ?? '', url).not.toMatch(/Cannot (POST|DELETE)/);
    }

    const held = mail();
    await s.sendMail(held);
    const kept = async () => inTenant((tx) => tx.rfq.findFirst({ where: { message: { subject: held.subject } } }));
    for (let i = 0; i < 100 && (await kept())?.status !== 'failed'; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await kept())?.status).toBe('failed');
    // It waits with the work to do. Nobody looks for it under what could not be read.
    const subjects = async (tab: string) => (await s.api('get', `/v1/rfqs?tab=${tab}`).expect(200)).body.items.map((r: { subject: string }) => r.subject);
    expect(await subjects('to_review')).toContain(held.subject);
    expect(await subjects('failed')).not.toContain(held.subject);
    // One notice about the plan is enough. Not one for each email.
    expect(await inTenant((tx) => tx.notification.count({ where: { kind: 'rfq.failed' } }))).toBe(0);
  });

  it('that ended does no work on its own either', async () => {
    const quote = await inTenant((tx) => tx.quotation.findFirstOrThrow());
    await inTenant((tx) => tx.followup.create({ data: { tenant_id: TENANT, quotation_id: quote.id, step: 60, due_at: days(-1) } }));
    expect(await s.get(FollowupsService).runTick(TENANT)).toEqual({ drafted: 0 });
    expect((await inTenant((tx) => tx.followup.findFirstOrThrow({ where: { step: 60 } }))).status).toBe('scheduled');

    const looked = vi.spyOn(s.get(ErpService), 'getActiveConnection');
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    expect(looked).not.toHaveBeenCalled();
    looked.mockRestore();

    // On a Monday the server itself has sent one already, before the plan ended.
    await inTenant((tx) => tx.tenantSettings.updateMany({ data: { weekly_email_sent_on: null } }));
    // 8 in the morning on a Monday in New York.
    await s.get(WeeklyService).runFor(TENANT, new Date('2027-01-04T13:05:00Z'));
    expect((await inTenant((tx) => tx.tenantSettings.findFirstOrThrow())).weekly_email_sent_on).toBeNull();
  });

  it('that runs again leaves kept mail alone while today has little reading left', async () => {
    const cfg = getConfig();
    const before = cfg.LLM_DAILY_CALL_LIMIT;
    const waiting = () => inTenant((tx) => tx.rfq.count({ where: { failure_code: 'plan.ended' } }));
    cfg.LLM_DAILY_CALL_LIMIT = await inTenant((tx) => tx.llmCall.count());
    try {
      await setPlan({ current_period_end: days(5) });
      await s.get(PlanService).readKeptMail(TENANT);
      expect(await waiting()).toBe(1);
    } finally {
      cfg.LLM_DAILY_CALL_LIMIT = before;
      await setPlan({ current_period_end: days(-15) });
    }
  });

  it('that is paid again reads what was kept', async () => {
    await s.get(PlatformService).setBillingCustomer(TENANT, 'cus_acme');
    const until = days(30);
    await pay('customer.subscription.updated', { id: 'sub_1', customer: 'cus_acme', status: 'active', items: { data: [{ current_period_end: unix(until) }] } }).expect(200);
    expect(await plan()).toMatchObject({ state: 'running', status: 'active', plan: 'starter' });
    expect(Math.abs(new Date((await plan()).endsAt).getTime() - until.getTime())).toBeLessThan(2_000);
    // Until it is read, not only until it is taken up: its request is counted at the end.
    const waiting = () => inTenant((tx) => tx.rfq.count({ where: { status: { notIn: ['drafted', 'needs_attention', 'needs_buyer', 'closed'] } } }));
    for (let i = 0; i < 100 && (await waiting()) > 0; i++) await new Promise((r) => setTimeout(r, 200));
    expect(await waiting()).toBe(0);
  });
});

describe('payments', () => {
  it('that fail give two weeks, and count from the first failure', async () => {
    const sub = { id: 'sub_1', customer: 'cus_acme' };
    const invoice = { customer: 'cus_acme', parent: { subscription_details: { subscription: 'sub_1' } }, lines: { data: [{ period: { end: unix(days(30)) } }] } };
    await pay('invoice.payment_failed', invoice).expect(200);
    const first = await plan();
    expect(first.state).toBe('overdue');
    expect(new Date(first.locksAt).getTime()).toBeGreaterThan(days(13.9).getTime());
    await pay('customer.subscription.updated', { ...sub, status: 'past_due' }).expect(200);
    expect((await plan()).locksAt).toBe(first.locksAt);
    await pay('invoice.paid', invoice).expect(200);
    expect(await plan()).toMatchObject({ state: 'running', status: 'active' });
  });

  it('ignores an event that is older than the last one, and an invoice that belongs to no subscription', async () => {
    await pay('invoice.payment_failed', { customer: 'cus_acme', subscription: 'sub_1' }, days(-1)).expect(200);
    expect((await plan()).state).toBe('running');
    const res = await pay('invoice.payment_failed', { customer: 'cus_acme' }).expect(200);
    expect(res.body.ignored).toBe(true);
    expect((await plan()).state).toBe('running');
  });

  it('for an old subscription do not touch the one that replaced it', async () => {
    const paid = (id: string, n: number) => ({ customer: 'cus_acme', parent: { subscription_details: { subscription: id } }, lines: { data: [{ period: { end: unix(days(n)) } }] } });
    await pay('invoice.paid', paid('sub_2', 365)).expect(200);
    const yearly = await plan();
    expect(new Date(yearly.endsAt).getTime()).toBeGreaterThan(days(360).getTime());
    await pay('customer.subscription.updated', { id: 'sub_1', customer: 'cus_acme', status: 'active', current_period_end: unix(days(20)) }).expect(200);
    await pay('invoice.payment_failed', paid('sub_1', 30)).expect(200);
    await pay('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_acme' }).expect(200);
    expect(await plan()).toMatchObject({ state: 'running', status: 'active', endsAt: yearly.endsAt });
    // After an end, a new subscription counts, also when its news was sent a little earlier.
    const early = new Date((clock += 60_000));
    await pay('customer.subscription.deleted', { id: 'sub_2', customer: 'cus_acme' }).expect(200);
    expect((await plan()).state).toBe('ended');
    await pay('customer.subscription.updated', { id: 'sub_1', customer: 'cus_acme', status: 'active', current_period_end: unix(days(30)) }, early).expect(200);
    expect((await plan()).state).toBe('running');
  });

  it('that fail on the very first try leave a pilot as it is', async () => {
    await setPlan({ plan: 'pilot', status: 'trialing', current_period_end: days(40) });
    await pay('invoice.payment_failed', { customer: 'cus_acme', billing_reason: 'subscription_create', subscription: 'sub_1' }).expect(200);
    expect(await plan()).toMatchObject({ state: 'running', status: 'trialing' });
  });

  it('do not count what the pilot already read in the same month', async () => {
    const { used } = await plan();
    expect(used).toBeGreaterThan(0);
    await s.get(PlanService).change(TENANT, () => ({ plan: 'lite', status: 'active', included_units: 300 }));
    expect(await plan()).toMatchObject({ plan: 'lite', used: 0, extra: 0 });
    await s.quoteFor(mail());
    expect((await plan()).used).toBe(1);
    await s.get(PlanService).change(TENANT, () => ({ plan: 'starter' }));
    expect((await plan()).used).toBe(1);
  });

  it('leave last month\'s extra requests to be billed, but never those of a pilot', async () => {
    const now = new Date();
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const change = (c: object) => inTenant((tx) => tx.billingSubscription.update({ where: { tenant_id: TENANT }, data: c }));
    await inTenant((tx) => tx.usageMeter.create({ data: { tenant_id: TENANT, period: last, metric: 'document_units', value: 1120 } }));
    await change({ plan: 'starter', status: 'active', included_units: 1000, units_before: 0, units_before_month: null, plan_before: null, included_before: null, plan_before_month: null });
    expect((await plan()).lastMonth).toEqual({ month: last, used: 1120, extra: 120, extraCharge: 150 });
    // A larger plan from this month on changes nothing about the month before, however often it is changed now.
    const plans = s.get(PlanService);
    await plans.change(TENANT, () => ({ plan: 'growth', included_units: 3000 }));
    await plans.change(TENANT, () => ({ plan: 'starter', included_units: 1100 }));
    expect((await plan()).lastMonth).toEqual({ month: last, used: 1120, extra: 120, extraCharge: 150 });
    await change({ plan: 'starter', included_units: 1000, plan_before: null, included_before: null, plan_before_month: null });
    // It became a paid plan during that month, after 100 requests as a pilot.
    await change({ units_before: 100, units_before_month: last });
    expect((await plan()).lastMonth).toMatchObject({ used: 1020, extra: 20, extraCharge: 25 });
    // It was still a pilot then.
    await change({ units_before_month: now.toISOString().slice(0, 7) });
    expect((await plan()).lastMonth).toBeNull();
    await change({ plan: 'pilot', units_before: 0, units_before_month: null });
    expect((await plan()).lastMonth).toBeNull();
    await inTenant((tx) => tx.usageMeter.deleteMany({ where: { period: last } }));
  });

  it('that stop end the plan at once, and an unknown customer changes nothing', async () => {
    await pay('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_acme' }).expect(200);
    expect(await plan()).toMatchObject({ state: 'ended', status: 'cancelled' });
    expect((await pay('invoice.paid', { customer: 'cus_other', subscription: 'x' }).expect(200)).body.unknownCustomer).toBe(true);
    await setPlan({});
  });
});

describe('news about the plan', () => {
  const notices = () => s.get(PlanNoticesService).runFor(TENANT);
  const kinds = async () => (await inTenant((tx) => tx.notification.findMany({ where: { kind: { startsWith: 'plan.' } }, orderBy: { created_at: 'asc' } }))).map((x) => x.kind);

  it('reaches the admins once for each step', async () => {
    await inTenant((tx) => tx.notification.deleteMany({}));
    await setPlan({ plan: 'pilot', status: 'trialing', current_period_end: days(5), included_units: 1000 });
    await notices();
    await notices();
    expect(await kinds()).toEqual(['plan.ending']);
    await setPlan({ plan: 'pilot', status: 'trialing', current_period_end: days(-1), included_units: 2 });
    await notices();
    expect((await kinds()).sort()).toEqual(['plan.ending', 'plan.overdue', 'plan.used_up']);
    await s.get(AlertsService).runFor(TENANT, new Date(Date.now() + 11 * 60_000));
    const text = await smtp.mailTo('admin@acme.test');
    expect(text).toMatch(/pilot/i);
  });
});

describe('the reading limit', () => {
  it('can be raised for one workspace', async () => {
    const llm = s.get(LlmService) as unknown as { cfg: { LLM_DAILY_CALL_LIMIT: number }; refuseOverLimit(t: string, task: string): Promise<void> };
    const before = llm.cfg.LLM_DAILY_CALL_LIMIT;
    const used = await inTenant((tx) => tx.llmCall.count());
    llm.cfg.LLM_DAILY_CALL_LIMIT = used;
    try {
      await expect(llm.refuseOverLimit(TENANT, 'extract_lines')).rejects.toThrow(/limit for reading/);
      await inTenant((tx) => tx.billingSubscription.update({ where: { tenant_id: TENANT }, data: { reading_factor: 3 } }));
      await expect(llm.refuseOverLimit(TENANT, 'extract_lines')).resolves.toBeUndefined();
    } finally {
      llm.cfg.LLM_DAILY_CALL_LIMIT = before;
    }
  });
});
