import { describe, expect, it } from 'vitest';
import { PLANS, cheapestPlan, extraCharge, planLocksAt, planState } from './plans.js';

const now = new Date('2027-03-10T12:00:00Z');
const day = (n: number) => new Date(now.getTime() + n * 86_400_000);
const state = (p: Partial<Parameters<typeof planState>[0]>) => planState({ status: 'active', endsAt: null, graceUntil: null, ...p }, now);

describe('the state of a plan', () => {
  it('runs without an end when none is set', () => {
    expect(state({})).toBe('running');
    expect(planLocksAt({ status: 'active', endsAt: null, graceUntil: null })).toBeNull();
  });

  it('says a pilot is ending in its last week, and leaves two weeks after the end', () => {
    expect(state({ status: 'trialing', endsAt: day(8) })).toBe('running');
    expect(state({ status: 'trialing', endsAt: day(7) })).toBe('ending');
    expect(state({ status: 'trialing', endsAt: day(-1) })).toBe('overdue');
    expect(state({ status: 'trialing', endsAt: day(-13.9) })).toBe('overdue');
    expect(state({ status: 'trialing', endsAt: day(-14) })).toBe('ended');
  });

  it('does not worry a paying customer before their month is over', () => {
    expect(state({ endsAt: day(1) })).toBe('running');
    expect(state({ endsAt: day(-1) })).toBe('overdue');
    expect(state({ endsAt: day(-15) })).toBe('ended');
  });

  it('gives a failed payment until its own date, even when the month runs longer', () => {
    expect(state({ status: 'grace', endsAt: day(25), graceUntil: day(3) })).toBe('overdue');
    expect(state({ status: 'grace', endsAt: day(25), graceUntil: day(-1) })).toBe('ended');
    expect(state({ status: 'past_due', endsAt: day(-1) })).toBe('overdue');
  });

  it('lets a cancelled plan run to the end that was paid, and no longer', () => {
    expect(state({ status: 'cancelled', endsAt: day(20) })).toBe('running');
    expect(state({ status: 'cancelled', endsAt: day(5) })).toBe('ending');
    expect(state({ status: 'cancelled', endsAt: day(-0.1) })).toBe('ended');
    expect(state({ status: 'cancelled' })).toBe('ended');
  });
});

describe('the price list', () => {
  it('gets cheaper for each request as plans grow', () => {
    const each = (['lite', 'starter', 'growth'] as const).map((id) => PLANS[id].monthly! / PLANS[id].requests!);
    expect(each).toEqual([...each].sort((a, b) => b - a));
  });

  it('charges a request above the plan at the rate of the plan, and nothing in a pilot', () => {
    expect(extraCharge('starter', 1040, 1000)).toBe(50);
    expect(extraCharge('growth', 2900, 3000)).toBe(0);
    expect(extraCharge('pilot', 900, 300)).toBe(0);
  });
});

describe('the cheapest plan for a number of requests', () => {
  const at = (n: number) => {
    const { id, extra, monthly } = cheapestPlan(n);
    return [id, extra, monthly];
  };

  it('counts what the extra requests cost', () => {
    expect(at(300)).toEqual(['lite', 0, 600]);
    expect(at(500)).toEqual(['lite', 200, 1000]);
    // 625 requests cost the same on both, so it is the one with room left.
    expect(at(625)).toEqual(['starter', 0, 1250]);
    expect(at(1700)).toEqual(['starter', 700, 2125]);
    expect(at(3000)).toEqual(['growth', 0, 2250]);
  });

  it('is agreed with us above the largest plan', () => {
    expect(at(3001)).toEqual(['scale', 0, null]);
  });
});
