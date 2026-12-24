import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { redisConnectionFromUrl } from '../../src/common/redis-connection.js';
import { BillingController } from '../../src/modules/billing/billing.controller.js';
import { ChannelsController } from '../../src/modules/intake/channels.controller.js';
import { verifyWebhook } from '../../src/modules/intake/webhook-auth.js';
import { assertUploadKey } from '../../src/modules/storage/tenant-keys.js';
import { testEnv } from './env.js';

describe('redisConnectionFromUrl', () => {
  it('keeps TLS, user name, password and database', () => {
    expect(redisConnectionFromUrl('rediss://app:p%40ss@cache.example.test:6380/2')).toEqual({
      host: 'cache.example.test',
      port: 6380,
      username: 'app',
      password: 'p@ss',
      db: 2,
      tls: { servername: 'cache.example.test' },
      maxRetriesPerRequest: null,
    });
  });
  it('leaves a plain local URL plain', () => {
    expect(redisConnectionFromUrl('redis://localhost')).toEqual({ host: 'localhost', port: 6379, maxRetriesPerRequest: null });
  });
});

describe('assertUploadKey', () => {
  const t = '10000000-0000-4000-8000-000000000001';
  const a = '20000000-0000-4000-8000-000000000001';
  it('accepts the key the upload session issued', () => {
    expect(() => assertUploadKey(t, a, `att/${t}/2027/01/${a}-bom.xlsx`)).not.toThrow();
  });
  it.each([
    ['another tenant', `att/30000000-0000-4000-8000-000000000001/2027/01/${a}-bom.xlsx`],
    ['another attachment', `att/${t}/2027/01/40000000-0000-4000-8000-000000000001-bom.xlsx`],
    ['another folder', `raw/${t}/2027/01/${a}-bom.xlsx`],
    ['a path that climbs out', `att/${t}/2027/01/${a}-/../../../x`],
  ])('refuses %s', (_name, key) => {
    expect(() => assertUploadKey(t, a, key)).toThrow(/does not belong/);
  });
});

describe('webhooks', () => {
  it('are closed until a secret is configured', async () => {
    expect(() => verifyWebhook('X', '', 'anything', () => 'anything')).toThrow(/not configured/);
    loadConfig(testEnv());
    const channels = new ChannelsController({} as never, {} as never, {} as never, {} as never);
    const billing = new BillingController({} as never, {} as never);
    const res = { type: () => undefined } as never;
    const req = { originalUrl: '/v1/webhooks/sms', rawBody: Buffer.from('{}') } as never;
    await expect(channels.graphWebhook(undefined, { value: [{ clientState: 'x' }] }, res)).rejects.toThrow(/not configured/);
    await expect(channels.gmailWebhook('x', {})).rejects.toThrow(/not configured/);
    await expect(channels.metaWebhook('x', req, {})).rejects.toThrow(/not configured/);
    await expect(channels.smsWebhook('x', req, {})).rejects.toThrow(/not configured/);
    expect(() => channels.verifyMeta('subscribe', 'x', 'c')).toThrow(/not configured/);
    await expect(billing.stripeWebhook(`t=${Math.floor(Date.now() / 1000)},v1=x`, req, {})).rejects.toThrow(/not configured/);
  });

  it('accepts a correctly signed SMS and refuses a changed one', async () => {
    loadConfig(testEnv({ TWILIO_AUTH_TOKEN: 'tok' }));
    const channels = new ChannelsController({ resolveExternal: async () => null } as never, {} as never, {} as never, {} as never);
    const body = { To: '+15550001', From: '+15550002', Body: '24 ea bolts', MessageSid: 'SM1' };
    const sig = crypto
      .createHmac('sha1', 'tok')
      .update('http://localhost:3001/v1/webhooks/smsBody24 ea boltsFrom+15550002MessageSidSM1To+15550001')
      .digest('base64');
    const req = { originalUrl: '/v1/webhooks/sms' } as never;
    await expect(channels.smsWebhook(sig, req, body)).resolves.toEqual({ ok: true, ignored: true });
    await expect(channels.smsWebhook(sig, req, { ...body, Body: '99 ea bolts' })).rejects.toThrow(/Invalid SMS/);
  });

  it('takes every message of a batch, and refuses a batch with one unproven item', async () => {
    loadConfig(testEnv({ GRAPH_WEBHOOK_CLIENT_STATE: 'state', META_APP_SECRET: 's' }));
    const channels = new ChannelsController({} as never, {} as never, {} as never, {} as never);
    const seen: string[] = [];
    channels.ingestExternalTextMessage = async (m) => {
      seen.push(m.externalMessageId);
      return { ok: true };
    };
    const res = { type: () => undefined } as never;
    const item = (id: string, clientState = 'state') => ({ clientState, subscriptionId: 'sub', resourceData: { id, body: '1 ea bolt' } });
    await channels.graphWebhook(undefined, { value: [item('g1'), item('g2')] }, res);
    await expect(channels.graphWebhook(undefined, { value: [item('g3'), item('g4', 'wrong')] }, res)).rejects.toThrow(/Invalid Graph/);

    const text = (id: string) => ({ id, from: '1555', text: { body: '1 ea bolt' } });
    const change = (...ids: string[]) => ({ value: { metadata: { phone_number_id: 'p' }, messages: ids.map(text) } });
    const payload = { entry: [{ changes: [change('m1', 'm2')] }, { changes: [change('m3')] }] };
    const raw = Buffer.from(JSON.stringify(payload));
    const sig = `sha256=${crypto.createHmac('sha256', 's').update(raw).digest('hex')}`;
    await channels.metaWebhook(sig, { rawBody: raw } as never, payload);
    expect(seen).toEqual(['g1', 'g2', 'm1', 'm2', 'm3']);
  });

  it('refuses an old billing event and does not turn an unrelated one into an active subscription', async () => {
    loadConfig(testEnv({ STRIPE_WEBHOOK_SECRET: 's' }));
    const billing = new BillingController({} as never, {} as never);
    const call = (event: object, age: number) => {
      const t = Math.floor(Date.now() / 1000) - age;
      const raw = JSON.stringify(event);
      const v1 = crypto.createHmac('sha256', 's').update(`${t}.${raw}`).digest('hex');
      return billing.stripeWebhook(`t=${t},v1=${v1}`, { rawBody: Buffer.from(raw) } as never, event);
    };
    const event = { type: 'customer.updated', data: { object: { customer: 'cus_1' } } };
    await expect(call(event, 0)).resolves.toEqual({ ok: true, ignored: true });
    await expect(call(event, 3600)).rejects.toThrow(/Invalid Billing/);
  });
});
