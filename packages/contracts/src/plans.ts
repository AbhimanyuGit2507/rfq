/**
 * The price list, and when a plan stops. The site, the app and the super admin panel all read it here.
 * Plans differ in how many requests they hold, never in what the product can do.
 */
export const PLAN_IDS = ['pilot', 'lite', 'starter', 'growth', 'scale'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface Plan {
  name: string;
  /** Dollars a month. Null when it is agreed with the customer. */
  monthly: number | null;
  /** Dollars, paid once. */
  once?: number;
  /** Requests a month. Null when it is agreed with the customer. */
  requests: number | null;
  /** Dollars for a request above the plan. */
  extra: number;
  /** How long it runs, when it is not month by month. */
  days?: number;
  for: string;
}

export const PLANS: Record<PlanId, Plan> = {
  pilot: { name: 'Pilot', monthly: null, once: 500, requests: 300, extra: 0, days: 60, for: 'Proof on your own requests' },
  lite: { name: 'Lite', monthly: 600, requests: 300, extra: 2, for: 'One or two people who quote' },
  starter: { name: 'Starter', monthly: 1250, requests: 1000, extra: 1.25, for: 'A team of three to five' },
  growth: { name: 'Growth', monthly: 2250, requests: 3000, extra: 0.75, for: 'A busy quote desk' },
  scale: { name: 'Scale', monthly: null, requests: null, extra: 0, for: 'Several branches or more than 3,000 requests' },
};

/**
 * Lines of past quotes a workspace can load to learn from. Every plan includes some. For more, we put the files
 * in order together with the customer, for a price paid once.
 */
export const PAST_QUOTES = { included: 2_000, setup: { lines: 30_000, once: 2_500 } } as const;

/** A yearly customer pays for ten months. */
export const YEARLY_MONTHS_PAID = 10;
/** Work goes on this long after a plan ran out or a payment failed. */
export const PLAN_GRACE_DAYS = 14;
const WARN_DAYS = 7;
const DAY = 86_400_000;

export const planName = (id: string): string => PLANS[id as PlanId]?.name ?? id;

export interface PlanTerms {
  status: string;
  /** The last day that is paid for, or the end of a pilot. Null = no end. */
  endsAt: Date | null;
  /** Set when a payment failed. */
  graceUntil: Date | null;
}
/** Overdue: past its end or a payment failed, and everything still works. Ended: people can look and download only. */
export type PlanState = 'running' | 'ending' | 'overdue' | 'ended';

const unpaid = (p: PlanTerms) => p.status === 'grace' || p.status === 'past_due';

/** When the workspace becomes look-only, or null when nothing would make it so. */
export function planLocksAt(p: PlanTerms): Date | null {
  if (p.status === 'cancelled') return p.endsAt ?? new Date(0);
  if (unpaid(p) && p.graceUntil) return p.graceUntil;
  return p.endsAt && new Date(p.endsAt.getTime() + PLAN_GRACE_DAYS * DAY);
}

export function planState(p: PlanTerms, now = new Date()): PlanState {
  const locks = planLocksAt(p);
  if (locks && locks <= now) return 'ended';
  if (unpaid(p) || (p.endsAt && p.endsAt <= now)) return 'overdue';
  const stops = p.status === 'trialing' || p.status === 'cancelled';
  return stops && p.endsAt && p.endsAt.getTime() - now.getTime() <= WARN_DAYS * DAY ? 'ending' : 'running';
}

/** What the requests above a plan cost this month, in dollars. */
export const extraCharge = (id: string, used: number, included: number): number =>
  Number((Math.max(0, used - included) * (PLANS[id as PlanId]?.extra ?? 0)).toFixed(2));

/** The plan that costs least for this many requests a month, extra ones included. */
export function cheapestPlan(requests: number): { id: PlanId; extra: number; monthly: number | null } {
  const largest = Math.max(...PLAN_IDS.map((id) => (PLANS[id].monthly === null ? 0 : PLANS[id].requests!)));
  if (requests > largest) return { id: 'scale', extra: 0, monthly: null };
  return PLAN_IDS.filter((id) => PLANS[id].monthly !== null)
    .map((id) => ({ id, extra: Math.max(0, requests - PLANS[id].requests!), monthly: PLANS[id].monthly! + extraCharge(id, requests, PLANS[id].requests!) }))
    .reduce((best, p) => (p.monthly <= best.monthly ? p : best));
}
