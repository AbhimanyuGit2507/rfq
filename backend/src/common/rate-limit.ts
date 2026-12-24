import { HttpException } from '@nestjs/common';
import type { RequestHandler } from 'express';

/** Counts a key within a minute. Redis in the app, so every API process shares one count. */
export type Counter = (key: string) => Promise<number>;

type RedisLike = { multi(): { incr(k: string): unknown; expire(k: string, s: number): unknown; exec(): Promise<unknown> } };

export function redisCounter(redis: RedisLike): Counter {
  return async (key) => {
    const multi = redis.multi();
    multi.incr(key);
    multi.expire(key, 60);
    const replies = (await multi.exec()) as Array<[Error | null, number]>;
    return replies[0]![1];
  };
}

/** At most this many requests a minute from one address. Lets requests through when it cannot count. */
export function rateLimit(counter: Counter, group: string, perMinute: number): RequestHandler {
  return (req, res, next) => {
    const key = `rate:${group}:${req.ip}:${Math.floor(Date.now() / 60_000)}`;
    const uncounted = new Promise<number>((resolve) => setTimeout(() => resolve(0), 500).unref());
    Promise.race([counter(key), uncounted])
      .catch(() => 0)
      .then((n) => {
        if (n <= perMinute) return next();
        res.setHeader('Retry-After', '60');
        next(new HttpException('Too many requests. Wait a minute and try again.', 429));
      }, next);
  };
}
