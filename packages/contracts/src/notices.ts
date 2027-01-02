/** What can happen that someone has to know about. Said the same way in the app and in an email. */
export interface NoticePayload {
  quotationId?: string;
  quoteNumber?: string;
  rfqId?: string;
  buyerName?: string | null;
  note?: string | null;
  reason?: string;
  /** Who did it. */
  by?: string;
  /** What it is about, when it is one thing. */
  about?: string;
  /** Whose work it was. */
  from?: string;
  count?: number;
  requests?: number;
  customers?: number;
  exceptions?: number;
  /** News about the plan of the workspace. */
  plan?: string;
  pilot?: boolean;
  endsAt?: string | null;
  locksAt?: string | null;
  used?: number;
  included?: number;
  extra?: number;
  /** Name of the ERP. */
  erp?: string;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';

export function describeNotice(kind: string, p: NoticePayload): { title: string; detail?: string; to: string } {
  const who = p.buyerName || 'The buyer';
  const quote = `/quote/${p.quotationId}/preview`;
  const request = p.rfqId ? `/rfq/${p.rfqId}` : '/inbox';
  switch (kind) {
    case 'buyer.accepted':
      return { title: `${who} accepted ${p.quoteNumber}`, detail: p.note ?? undefined, to: quote };
    case 'buyer.question':
      return { title: `${who} asked about ${p.quoteNumber}`, detail: p.note ?? undefined, to: quote };
    case 'followup.due':
      return { title: `Time to follow up on ${p.quoteNumber}`, to: '/inbox?tab=followups' };
    case 'rfq.failed':
      return { title: 'A request could not be quoted', detail: p.reason, to: request };
    case 'intake.failed':
      return { title: 'An email could not be read', detail: p.reason, to: '/inbox' };
    case 'rfq.assigned':
      return (p.count ?? 1) > 1 ? { title: `${p.by} assigned you ${p.count} requests`, to: '/inbox' } : { title: `${p.by} assigned you a request`, to: request };
    case 'work.handed_over':
      return {
        title: `Work reassigned to you from ${p.from}`,
        detail: [count(p.requests ?? 0, 'open request'), count(p.customers ?? 0, 'customer'), ...(p.exceptions ? [count(p.exceptions, 'exception')] : [])].join(', '),
        to: '/inbox',
      };
    case 'approval.needed':
      return { title: `${p.by} asks you to approve ${p.quoteNumber}`, to: '/inbox?tab=awaiting_approval' };
    case 'quote.approved':
      return { title: `${p.by} approved ${p.quoteNumber}`, detail: p.note ?? undefined, to: quote };
    case 'quote.sent_back':
      return { title: `${p.by} sent ${p.quoteNumber} back to you`, detail: p.note ?? undefined, to: request };
    case 'money.found':
      return { title: `${count(p.count ?? 0, 'open exception')} in your ERP records`, detail: 'Bills, invoices, orders and stock to review.', to: '/exceptions' };
    case 'money.assigned':
      return (p.count ?? 1) > 1
        ? { title: `${p.by} assigned you ${p.count} exceptions`, detail: p.about, to: '/exceptions?show=mine' }
        : { title: `${p.by} assigned you an exception`, detail: p.about, to: '/exceptions?show=mine' };
    case 'erp.refused':
      return { title: `${p.erp} refused the connection`, detail: `${p.reason ?? ''} Until it is connected again, items, customers and prices stay as they were.`.trim(), to: '/settings/erp' };
    case 'erp.offline':
      return { title: `${p.erp} has not answered since ${day(p.endsAt)}`, detail: 'Items, customers and prices are as old as that. Check that the computer it runs on is on.', to: '/settings/erp' };
    case 'learning.ready':
      return { title: 'Learning has passed its test on your own quotes', detail: 'You can now let it fill in lines it is sure of. A person still approves every quote.', to: '/learning' };
    case 'learning.paused':
      return { title: 'Learning was paused', detail: 'It was wrong too often lately, or no longer passes its test. Your team chooses those items again.', to: '/learning' };
    case 'plan.ending':
      return { title: `Your ${p.pilot ? 'pilot' : `${p.plan} plan`} ends on ${day(p.endsAt)}`, detail: 'Tell us how you want to go on, so your quotes do not stop.', to: '/plan' };
    case 'plan.overdue':
      return { title: `${p.pilot ? 'Your pilot is over' : 'Your payment is late'}`, detail: `Everything keeps working until ${day(p.locksAt)}.`, to: '/plan' };
    case 'plan.ended':
      return { title: `Your ${p.pilot ? 'pilot' : 'plan'} has ended`, detail: 'You can look at everything and download it. New emails are kept, and read once your plan runs again.', to: '/plan' };
    case 'plan.nearly_full':
      return { title: `You have used ${p.used} of the ${p.included} requests in your ${p.pilot ? 'pilot' : 'plan'}`, detail: 'Nothing stops when they are used up.', to: '/plan' };
    case 'plan.used_up':
      return {
        title: `You have used all ${p.included} requests in your ${p.pilot ? 'pilot' : 'plan this month'}`,
        detail: p.extra ? `Nothing stops. Each further request costs $${p.extra.toFixed(2)}.` : 'Nothing stops, and nothing is charged for more.',
        to: '/plan',
      };
    default:
      return { title: 'A new request is ready', to: request };
  }
}
