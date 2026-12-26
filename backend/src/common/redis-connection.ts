import { Queue, type QueueOptions } from 'bullmq';
import type { RedisOptions } from 'ioredis';

/** Redis answers in a millisecond. After this long it is away. */
export const REDIS_ANSWER_MS = 8_000;

/** Somebody who hands in a job gets an answer while Redis is away. */
export class AnsweringQueue extends Queue {
  constructor(name: string, opts: QueueOptions) {
    super(name, { ...opts, connection: { ...opts.connection, commandTimeout: REDIS_ANSWER_MS } as QueueOptions['connection'] });
    // The worker of this queue is made with the same options, and it waits for its next job as long as it takes.
    this.opts.connection = opts.connection;
  }
}

/**
 * BullMQ connection options from a Redis URL. Hosted Redis usually needs TLS (rediss://), a user
 * name and sometimes a database number, so every part of the URL has to be carried over.
 */
export function redisConnectionFromUrl(raw: string): RedisOptions {
  const url = new URL(raw);
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(`REDIS_URL must start with redis:// or rediss://, got ${url.protocol}//`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const db = url.pathname.replace(/^\//, '');
  if (db && !/^\d+$/.test(db)) throw new Error('REDIS_URL database must be a number');
  return {
    host,
    port: Number(url.port || 6379),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(db ? { db: Number(db) } : {}),
    ...(url.protocol === 'rediss:' ? { tls: { servername: host } } : {}),
    maxRetriesPerRequest: null,
  };
}
