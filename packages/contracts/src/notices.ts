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
  /** Whose work it was. */
  from?: string;
  count?: number;
  requests?: number;
  customers?: number;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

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
      return { title: `Time to follow up on ${p.quoteNumber}`, to: '/followups' };
    case 'rfq.failed':
      return { title: 'A request could not be quoted', detail: p.reason, to: request };
    case 'intake.failed':
      return { title: 'An email could not be read', detail: p.reason, to: '/inbox' };
    case 'rfq.assigned':
      return (p.count ?? 1) > 1 ? { title: `${p.by} gave you ${p.count} requests`, to: '/inbox' } : { title: `${p.by} gave you a request`, to: request };
    case 'work.handed_over':
      return {
        title: `You took over from ${p.from}`,
        detail: `${count(p.requests ?? 0, 'open request')} and ${count(p.customers ?? 0, 'customer')}`,
        to: '/inbox',
      };
    case 'approval.needed':
      return { title: `${p.by} asks you to approve ${p.quoteNumber}`, to: '/approvals' };
    case 'quote.approved':
      return { title: `${p.by} approved ${p.quoteNumber}`, detail: p.note ?? undefined, to: quote };
    case 'quote.sent_back':
      return { title: `${p.by} sent ${p.quoteNumber} back to you`, detail: p.note ?? undefined, to: request };
    default:
      return { title: 'A new request is ready', to: request };
  }
}
