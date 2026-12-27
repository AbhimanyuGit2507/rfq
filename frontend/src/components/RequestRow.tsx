import React from 'react';
import { Link } from 'react-router-dom';
import { Mail, PackageCheck } from 'lucide-react';
import { HexMark } from './HexMark';
import { StatusBadge } from './ui';
import { useAuth } from '../lib/auth';
import { formatMoney, formatRelativeAge } from '../lib/format';

export interface InboxItem {
  id: string;
  receivedAt: string;
  customerName: string | null;
  subject: string | null;
  senderAddress: string;
  intent: string;
  status: string;
  failureCode?: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  lineCount: number;
  quotationId: string | null;
  /** The purchase order this email became. */
  orderId?: string | null;
  quoteNumber: string | null;
  quoteStatus: string | null;
  quoteOutcome?: string | null;
  aboutQuote: string | null;
  changeCount: number | null;
  total: string | null;
  criticalCount: number;
  openLineCount: number;
  reasons: string[];
}

/** The next thing to do on a request, in words. Someone who can only look is told how it stands instead. */
export function nextStep(r: InboxItem, canEdit = true): { text: string; state: 'open' | 'manager' | 'settled' } | null {
  if (r.failureCode === 'plan.ended') return { text: 'On hold until your plan is renewed', state: 'open' };
  if (r.failureCode === 'limit.reached') return { text: 'Will be read within a day', state: 'open' };
  if (r.failureCode === 'sender.limit') return { text: 'Not read, unknown sender', state: 'manager' };
  if (r.status === 'failed') return { text: 'Could not be read', state: 'manager' };
  if (r.changeCount !== null && r.status === 'needs_attention') {
    const what = r.changeCount === 0 ? 'Buyer replied' : `Buyer requested ${r.changeCount} ${r.changeCount === 1 ? 'change' : 'changes'} to`;
    return { text: `${what} ${r.aboutQuote ?? 'a quote'}`, state: 'open' };
  }
  if (r.status === 'closed') return { text: r.failureCode === 'duplicate' ? 'Duplicate' : 'Closed', state: 'settled' };
  if (!r.quotationId) return null;
  if (r.quoteOutcome === 'won') return { text: 'Accepted', state: 'settled' };
  if (r.quoteOutcome === 'lost') return { text: 'Lost', state: 'settled' };
  if (r.quoteStatus === 'sent') return { text: 'Sent', state: 'settled' };
  // What a manager had to look at has been looked at.
  if (r.quoteStatus === 'approved') return { text: 'Approved, ready to send', state: 'settled' };
  const parts = [
    ...(r.customerName ? [] : [canEdit ? 'Select a customer' : 'Unknown customer']),
    ...(r.openLineCount > 0 ? [`${r.openLineCount} of ${r.lineCount} lines ${!canEdit ? 'open' : r.openLineCount === 1 ? 'needs review' : 'need review'}`] : []),
  ];
  if (parts.length > 0) return { text: parts.join(', '), state: 'open' };
  if (r.criticalCount > 0) return { text: r.reasons[0] ?? 'Needs a manager', state: 'manager' };
  return { text: 'Ready to approve', state: 'settled' };
}

export function RequestRow({ row }: { row: InboxItem }) {
  const step = nextStep(row, useAuth().can('quote:edit'));
  const Icon = row.intent === 'PURCHASE_ORDER' ? PackageCheck : Mail;
  return (
    <Link
      to={row.orderId ? `/orders/${row.orderId}` : `/rfq/${row.id}`}
      className="grid min-w-0 flex-1 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-3 -outline-offset-2 hover:bg-blue-50 sm:px-5 md:grid-cols-[1.25rem_minmax(0,1.4fr)_minmax(0,1fr)_7rem_4rem]"
    >
      {step ? <HexMark state={step.state} className="h-5 w-5" /> : <Icon className="h-5 w-5 text-slate-400" aria-hidden />}
      <span className="min-w-0">
        <span className="block truncate font-semibold">{row.subject || 'No subject'}</span>
        <span className="block truncate text-xs text-slate-600">
          {row.customerName ?? row.senderAddress}
          {row.quoteNumber && `, ${row.quoteNumber}`}
          {row.ownerName && `, ${row.ownerName}`}
        </span>
      </span>
      <span
        className={`col-start-2 row-start-2 truncate text-sm md:col-start-auto md:row-start-auto ${
          step?.state === 'open' ? 'font-semibold' : step?.state === 'manager' ? 'text-red-700' : 'text-slate-600'
        }`}
      >
        {step ? step.text : row.intent === 'NEW_RFQ' ? 'Reading…' : <StatusBadge value={row.intent} />}
      </span>
      <span className="col-start-3 row-start-1 text-right font-semibold tabular-nums md:col-start-auto md:row-start-auto">
        {row.quotationId && Number(row.total) > 0 ? formatMoney(row.total) : ''}
      </span>
      <span className="col-start-3 row-start-2 text-right text-xs text-slate-500 tabular-nums md:col-start-auto md:row-start-auto">
        {formatRelativeAge(row.receivedAt)}
      </span>
    </Link>
  );
}
