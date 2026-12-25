import crypto from 'node:crypto';
import type { Redis } from 'ioredis';

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export interface ErpLock {
  /** Extends the lock. False means another process may hold it now, so nothing more may be written. */
  renew(): Promise<boolean>;
}

/**
 * Runs `fn` while holding `key`, extending the lock for as long as `fn` runs. The
 * lifetime only matters if this process dies: a slow QuickBooks call cannot outlive it.
 * Returns `busy` when someone else holds the lock.
 */
export async function withRenewedLock<T>(
  client: Pick<Redis, 'set' | 'eval'>,
  key: string,
  ttlMs: number,
  fn: (lock: ErpLock) => Promise<T>,
): Promise<{ busy: true } | { busy: false; value: T }> {
  const token = crypto.randomUUID();
  if ((await client.set(key, token, 'PX', ttlMs, 'NX')) !== 'OK') return { busy: true };
  const renew = async () => Number(await client.eval(RENEW, 1, key, token, String(ttlMs))) === 1;
  // A missed renewal is not fatal on its own: `renew` is called again before every write.
  const timer = setInterval(() => void renew().catch(() => undefined), Math.floor(ttlMs / 3));
  try {
    return { busy: false, value: await fn({ renew }) };
  } finally {
    clearInterval(timer);
    // If this fails the lock runs out by itself; the finished work must not be reported as failed.
    await client.eval(RELEASE, 1, key, token).catch(() => undefined);
  }
}

const STEP_MS = 250;

/** Runs `fn` under the first of `keys` that is free, waiting up to `waitMs` for one. */
export async function withAnyLock<T>(
  client: Pick<Redis, 'set' | 'eval'>,
  keys: readonly string[],
  ttlMs: number,
  waitMs: number,
  fn: (lock: ErpLock) => Promise<T>,
): Promise<{ busy: true } | { busy: false; value: T }> {
  for (let waited = 0; ; waited += STEP_MS) {
    for (const key of keys) {
      const res = await withRenewedLock(client, key, ttlMs, fn);
      if (!res.busy) return res;
    }
    if (waited >= waitMs) return { busy: true };
    await new Promise((r) => setTimeout(r, STEP_MS));
  }
}
