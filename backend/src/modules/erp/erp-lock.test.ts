import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withAnyLock, withRenewedLock } from './erp-lock.js';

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

describe('withAnyLock', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const work = (log: string[], name: string) => async () => {
    log.push(name);
    await new Promise((res) => setTimeout(res, 10_000));
    return name;
  };

  it('lets as many run at once as there are keys, and the rest wait their turn', async () => {
    const r = fakeRedis();
    const log: string[] = [];
    const all = Promise.all(['a', 'b', 'c'].map((n) => withAnyLock(r.client, ['k', 'k:2'], 60_000, 60_000, work(log, n))));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await all).toEqual(['a', 'b', 'c'].map((value) => ({ busy: false, value })));
  });

  it('gives up after the time it was given', async () => {
    const r = fakeRedis();
    r.steal('k');
    const res = withAnyLock(r.client, ['k'], 60_000, 5_000, async () => 'x');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await res).toEqual({ busy: true });
  });
});
