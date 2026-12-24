import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withRenewedLock } from './erp-lock.js';

/** The two scripts and SET NX PX, on a clock vitest controls. */
function fakeRedis() {
  const store = new Map<string, { value: string; expires: number }>();
  const live = (k: string) => {
    const e = store.get(k);
    return e && e.expires > Date.now() ? e : undefined;
  };
  return {
    live,
    steal: (k: string) => store.set(k, { value: 'someone-else', expires: Date.now() + 60_000 }),
    client: {
      set: async (k: string, value: string, _px: string, ttl: number) => {
        if (live(k)) return null;
        store.set(k, { value, expires: Date.now() + ttl });
        return 'OK';
      },
      eval: async (script: string, _n: number, k: string, token: string, ttl?: string) => {
        const e = live(k);
        if (!e || e.value !== token) return 0;
        if (script.includes('pexpire')) e.expires = Date.now() + Number(ttl);
        else store.delete(k);
        return 1;
      },
    } as never,
  };
}

describe('withRenewedLock', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('stays held for an operation much longer than its lifetime, then is released', async () => {
    const r = fakeRedis();
    const slow = withRenewedLock(r.client, 'k', 60_000, () => new Promise((res) => setTimeout(() => res('done'), 300_000)));
    await vi.advanceTimersByTimeAsync(299_000);
    expect(r.live('k')).toBeDefined();
    expect(await withRenewedLock(r.client, 'k', 60_000, async () => 'second')).toEqual({ busy: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await slow).toEqual({ busy: false, value: 'done' });
    expect(r.live('k')).toBeUndefined();
  });

  it('tells the holder when the lock was lost, and leaves the new holder alone', async () => {
    const r = fakeRedis();
    const res = await withRenewedLock(r.client, 'k', 60_000, async (lock) => {
      expect(await lock.renew()).toBe(true);
      r.steal('k');
      return lock.renew();
    });
    expect(res).toEqual({ busy: false, value: false });
    expect(r.live('k')?.value).toBe('someone-else');
  });
});
