import { planName, type PlanId, type PlanState } from '@cd/contracts';
import { apiFetch } from '../api/client';
import { formatDate, formatMoney } from '../lib/format';

export interface Workspace {
  id: string;
  name: string;
  createdAt: string;
  suspended: boolean;
  deleteAfter: string | null;
  plan: PlanId;
  planName: string;
  status: string;
  state: PlanState;
  endsAt: string | null;
  locksAt: string | null;
  included: number;
  used: number;
  extra: number;
  extraCharge: number;
  /** Requests above the plan in the month that is over. */
  lastMonth: { month: string; used: number; extra: number; extraCharge: number } | null;
  monthlyPrice: number | null;
  readingFactor: number;
  people: number;
  joined: number;
  lastActiveAt: string | null;
  lastMailAt: string | null;
  failed: number;
  kept: number;
  /** Mail of unknown senders over the hourly limit. */
  strangers: number;
  aiCost30Days: number;
  setupDone: number;
  setupTotal: number;
  /** Lines of past quotes they may load to learn from. */
  pastLines: number;
  pastSetupAskedAt: string | null;
}

export interface Attention {
  workspaceId: string;
  workspace: string;
  kind: 'ended' | 'overdue' | 'ending' | 'deleting' | 'failed' | 'near_limit' | 'to_bill' | 'wants_setup' | 'no_mail' | 'not_joined' | 'quiet';
  count?: number;
  at?: string | null;
}

export interface Overview {
  totals: { monthly: number; paying: number; pilots: number; aiCost30Days: number; newRequests: number };
  attention: Attention[];
  /** Mail to addresses that belong to nobody, in the last seven days. */
  unknownMail: Array<{ address: string; count: number; lastAt: string }>;
  workspaces: Workspace[];
}

export interface Event {
  id: string;
  at: string;
  action: string;
  by: string | null;
  workspaceId: string | null;
  workspace: string | null;
  detail: Record<string, unknown>;
}

export interface Person {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  lastActiveAt: string | null;
}

export interface WorkspaceDetail extends Omit<Workspace, 'people'> {
  people: Person[];
  note: string;
  products: string | null;
  timezone: string | null;
  billingCustomer: string | null;
  setup: Array<{ id: string; done: boolean }>;
  months: Array<{ month: string; requests: number }>;
  erp: Array<{ provider: string; status: string; checkedAt: string | null }>;
  mailboxes: Array<{ address: string; intake: string; status: string; lastMessageAt: string | null }>;
  failedWork: Array<{ id: string; stage: string; at: string }>;
  activity: Event[];
}

export interface PilotRequest {
  id: string;
  createdAt: string;
  name: string;
  company: string;
  email: string;
  erp: string;
  note: string;
  status: 'new' | 'talking' | 'customer' | 'closed';
  workspaceId: string | null;
}

export interface SystemState {
  worker: boolean;
  database: boolean;
  redis: boolean;
  storage: boolean;
  reader: boolean;
  mail: boolean;
  payments: boolean;
  ai: { provider: string; calls: number; failed: number };
  queues: Array<{ name: string; waiting: number; active: number; delayed: number; failed: number }>;
}

export const call = <T,>(path: string, method = 'GET', body?: unknown): Promise<T> =>
  apiFetch<T>(`/v1/operator${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** The day itself: ends are kept as the last second of a day in UTC, which is still that day in the Americas. */
export const dayOf = (iso: string | null | undefined): string => (iso ? formatDate(iso.slice(0, 10)) : '');

export type Standing = 'paying' | 'pilot' | 'ending' | 'overdue' | 'ended' | 'paused' | 'deleting';
export function standingOf(w: Workspace): Standing {
  if (w.deleteAfter) return 'deleting';
  if (w.suspended) return 'paused';
  if (w.state !== 'running') return w.state;
  return w.plan === 'pilot' ? 'pilot' : 'paying';
}

export const STANDING: Record<Standing, { label: string; tone: string }> = {
  paying: { label: 'Paying', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  pilot: { label: 'Pilot', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  ending: { label: 'Ends soon', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  overdue: { label: 'Overdue', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  ended: { label: 'Ended', tone: 'bg-red-50 text-red-700 ring-red-200' },
  paused: { label: 'Paused', tone: 'bg-slate-200 text-slate-700 ring-slate-300' },
  deleting: { label: 'Being deleted', tone: 'bg-red-50 text-red-700 ring-red-200' },
};

/** One sentence for each thing that needs somebody, after the name of the customer. */
export function sayAttention(a: Attention, pilot: boolean): string {
  switch (a.kind) {
    case 'overdue':
      return pilot ? `The pilot is over. They can still work until ${dayOf(a.at)}.` : `The payment is late. They can still work until ${dayOf(a.at)}.`;
    case 'ended':
      return `The ${pilot ? 'pilot' : 'plan'} ended and they can only look. Agree what comes next.`;
    case 'ending':
      return `The ${pilot ? 'pilot' : 'plan'} ends on ${dayOf(a.at)}.`;
    case 'failed':
      return `${a.count} ${a.count === 1 ? 'request' : 'requests'} failed in the last seven days.`;
    case 'near_limit':
      return `${a.count?.toLocaleString()} requests used, nearly all or more than the ${pilot ? 'pilot' : 'plan'} holds.`;
    case 'to_bill':
      return `Add ${formatMoney(a.count)} to their next bill, for last month’s extra requests.`;
    case 'wants_setup':
      return `They asked for the past quotes setup on ${dayOf(a.at)}.`;
    case 'not_joined':
      return `Nobody has joined since the invitation on ${dayOf(a.at)}.`;
    case 'no_mail':
      return 'Set up, but no buyer’s email has arrived yet.';
    case 'quiet':
      return a.at ? `Nobody has used it since ${dayOf(a.at)}.` : 'Nobody has used it yet.';
    case 'deleting':
      return `Will be deleted on ${dayOf(a.at)}.`;
  }
}

const EVENTS: Record<string, string> = {
  login: 'Signed in',
  'workspace.created': 'Customer added',
  'workspace.suspended': 'Paused',
  'past_quotes.allowed': 'Past quotes limit changed',
  'workspace.resumed': 'Access restored',
  'plan.changed': 'Plan changed',
  'plan.paid': 'Marked as paid',
  note: 'Note changed',
  sign_in_link: 'Sign-in link sent',
  two_step_reset: 'Two-factor authentication turned off',
  retry_failed: 'Failed requests run again',
  'deletion.requested': 'Deletion started',
  'deletion.cancelled': 'Deletion stopped',
  'pilot_request.changed': 'Pilot request changed',
  'pilot_request.deleted': 'Pilot request deleted',
  'update.sent': 'Product update sent',
  'update.stopped': 'Product update stopped',
  'update.resumed': 'Product update sent on',
  'update_subscriber.deleted': 'Address deleted from product updates',
};
export const eventName = (action: string): string => EVENTS[action] ?? action;

export function eventDetail(e: Event): string {
  const d = e.detail as { subject?: string; until?: string; started?: number; plan?: string; after?: { plan?: string; monthlyPrice?: number | null; endsAt?: string | null } };
  if (e.action === 'plan.paid') return `until ${dayOf(d.until)}`;
  if (e.action === 'retry_failed') return `${d.started} started`;
  if (e.action === 'plan.changed' && d.after) {
    return [planName(d.after.plan ?? ''), d.after.monthlyPrice ? `${formatMoney(d.after.monthlyPrice)} a month` : '', d.after.endsAt ? `until ${dayOf(d.after.endsAt)}` : ''].filter(Boolean).join(', ');
  }
  return d.subject ?? '';
}
