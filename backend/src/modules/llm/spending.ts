import { getConfig } from '../../common/config.js';
import type { RedisService } from '../redis/redis.service.js';

const keyOfToday = () => `ai:spent:${new Date().toISOString().slice(0, 10)}`;

/** Adds up what the AI costs all workspaces together in a day. */
export async function addSpending(redis: RedisService, usd: number): Promise<void> {
  if (usd > 0) await redis.getClient().multi().incrbyfloat(keyOfToday(), usd).expire(keyOfToday(), 2 * 86_400).exec();
}

export async function totalLimitReached(redis: RedisService): Promise<boolean> {
  return Number((await redis.getClient().get(keyOfToday())) ?? 0) >= getConfig().LLM_TOTAL_DAILY_USD_LIMIT;
}
