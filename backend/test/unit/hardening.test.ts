import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config.js';
import { redisConnectionFromUrl } from '../../src/common/redis-connection.js';
import { BillingController } from '../../src/modules/billing/billing.controller.js';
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
    const billing = new BillingController({} as never, {} as never);
    const req = { rawBody: Buffer.from('{}') } as never;
    await expect(billing.stripeWebhook(`t=${Math.floor(Date.now() / 1000)},v1=x`, req, {})).rejects.toThrow(/not configured/);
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
