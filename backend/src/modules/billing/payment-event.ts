import { PLAN_GRACE_DAYS } from '@cd/contracts';
import type { BillingSubscription } from '@prisma/client';
import type { PlanChange } from './plan.service.js';

type Seconds = number | null | undefined;
interface PaymentObject {
  id?: string;
  customer?: string | { id?: string };
  status?: string;
  /** Up to 2025 here, since then on each item. */
  current_period_end?: Seconds;
  items?: { data?: Array<{ current_period_end?: Seconds }> };
  cancel_at?: Seconds;
  cancel_at_period_end?: boolean;
  /** On an invoice: `subscription_create` for the first one of a subscription. */
  billing_reason?: string | null;
  /** On an invoice: which subscription it is for. A one-off invoice has none. */
  subscription?: string | { id?: string } | null;
  parent?: { subscription_details?: { subscription?: string | { id?: string } | null } | null } | null;
  lines?: { data?: Array<{ period?: { end?: Seconds } }> };
}
export interface PaymentEvent {
  type?: string;
  created?: number;
  data?: { object?: PaymentObject };
}

/** Events that say a subscription is new or was just paid. An update can be about anything. */
const STARTS = new Set(['customer.subscription.created', 'invoice.paid']);

const idOf = (v: string | { id?: string } | null | undefined) => (typeof v === 'string' ? v : v?.id);
const latest = (times: Seconds[]): Date | undefined => {
  const known = times.filter((t): t is number => typeof t === 'number');
  return known.length ? new Date(Math.max(...known) * 1000) : undefined;
};

type Before = Pick<BillingSubscription, 'status' | 'external_sub_id' | 'last_event_at' | 'grace_until'>;

/**
 * What a payment event says about the plan, or null when it says nothing. `change` is null when the news is old or
 * about a subscription that another one replaced. Which plan it is and what it costs is never read from here: that
 * is set in the super admin panel.
 */
export function readPaymentEvent(event: PaymentEvent): { customer: string; change: (now: Before) => PlanChange | null } | null {
  const o = event.data?.object;
  const customer = idOf(o?.customer);
  if (!o || !customer) return null;
  const at = new Date((event.created ?? Date.now() / 1000) * 1000);
  const read = (subscription: string | undefined, change: (graceUntil: Date | null) => PlanChange) => ({
    customer,
    change: (now: Before): PlanChange | null => {
      const news = change(now.grace_until);
      const other = Boolean(now.external_sub_id && subscription !== now.external_sub_id);
      // Someone who moves to another subscription pays the new one before the old one is ended.
      const takesOver = other && news.status === 'active' && (now.status === 'cancelled' || STARTS.has(event.type ?? ''));
      if (other && !takesOver) return null;
      const late = Boolean(now.last_event_at && now.last_event_at > at);
      if (late && !(takesOver && now.status === 'cancelled')) return null;
      return { external_customer_id: customer, external_sub_id: subscription, last_event_at: at, ...news };
    },
  });
  /** Trying the card again and again does not move the date. */
  const unpaid = (graceUntil: Date | null): PlanChange => ({
    status: 'grace',
    grace_until: graceUntil ?? new Date(at.getTime() + PLAN_GRACE_DAYS * 86_400_000),
  });

  if (event.type?.startsWith('invoice.')) {
    const subscription = idOf(o.parent?.subscription_details?.subscription ?? o.subscription);
    if (!subscription) return null;
    // A subscription whose first payment fails never started, so whatever ran before it goes on.
    if (event.type === 'invoice.payment_failed') return o.billing_reason === 'subscription_create' ? null : read(subscription, unpaid);
    if (event.type !== 'invoice.paid') return null;
    const until = latest((o.lines?.data ?? []).map((l) => l.period?.end));
    return read(subscription, () => ({ status: 'active', grace_until: null, ...(until ? { current_period_end: until } : {}) }));
  }

  if (event.type === 'customer.subscription.deleted') {
    return read(o.id, () => ({ status: 'cancelled', grace_until: null, current_period_end: at }));
  }
  if (event.type !== 'customer.subscription.created' && event.type !== 'customer.subscription.updated') return null;
  const until = latest([o.current_period_end, ...(o.items?.data ?? []).map((i) => i.current_period_end)]);
  switch (o.status) {
    case 'active':
    case 'trialing': {
      const stops = o.cancel_at ? new Date(o.cancel_at * 1000) : o.cancel_at_period_end ? until : undefined;
      if (stops) return read(o.id, () => ({ status: 'cancelled', grace_until: null, current_period_end: stops }));
      return read(o.id, () => ({ status: 'active', grace_until: null, ...(until ? { current_period_end: until } : {}) }));
    }
    case 'past_due':
    case 'unpaid':
      return read(o.id, unpaid);
    case 'canceled':
      return read(o.id, () => ({ status: 'cancelled', grace_until: null, current_period_end: at }));
    default:
      return null;
  }
}
