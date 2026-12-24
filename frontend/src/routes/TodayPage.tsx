import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { describeNotice, useNotices } from '../components/Notifications';
import { type InboxItem, RequestRow } from '../components/RequestRow';
import { UnreadMail, useUnreadMail } from '../components/UnreadMail';
import { PageHeader } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatMoney, formatRelativeAge } from '../lib/format';

function Block({ title, more, children }: { title: string; more?: { to: string; label: string }; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {more && (
          <Link to={more.to} className="shrink-0 text-sm text-blue-700 hover:underline">
            {more.label}
          </Link>
        )}
      </div>
      <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">{children}</ul>
    </section>
  );
}

const line = 'flex flex-wrap items-baseline justify-between gap-x-4 px-4 py-3 text-sm hover:bg-blue-50';

/** What needs this person now, most urgent first. Empty sections are left out. */
export function TodayPage() {
  const { session, can } = useAuth();
  const { data: notices } = useNotices();
  const { data: requests, isLoading } = useQuery({
    queryKey: ['rfqs', 'to_review', 'today'],
    queryFn: () => apiFetch<{ items: InboxItem[] }>('/v1/rfqs?tab=to_review&limit=100'),
  });
  const { data: approvals } = useQuery({
    queryKey: ['rfqs', 'awaiting_approval', 'badge'],
    queryFn: () => apiFetch<{ items: InboxItem[] }>('/v1/rfqs?tab=awaiting_approval'),
    enabled: can('quote:approve_exceptions'),
  });
  const { data: stale } = useQuery({
    queryKey: ['today', 'stale'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; quoteNumber: string; customerName: string | null; total: string | null; validUntil: string }> }>(
        '/v1/today/stale-quotes',
      ),
  });
  const { data: followups } = useQuery({
    queryKey: ['followups', 'drafted'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; quotation_id: string; draft_subject: string | null; due_at: string }> }>(
        '/v1/followups?status=drafted',
      ),
  });
  const { data: orders } = useQuery({
    queryKey: ['orders', 'badge'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; status: string; buyer_po_number?: string | null; customer?: { name: string } | null; header?: { source?: string; acceptedBy?: string | null } }> }>(
        '/v1/orders',
      ),
  });

  const replies = (notices?.items ?? []).filter((n) => !n.readAt && n.kind.startsWith('buyer.'));
  // A rep sees their own work and what nobody has taken; a manager's list is the same, so it stays short.
  const todo = (requests?.items ?? []).filter((r) => !r.ownerUserId || r.ownerUserId === session?.user.id);
  const waiting = approvals?.items ?? [];
  const due = followups?.items ?? [];
  const expiring = stale?.items ?? [];
  const toCheck = (orders?.items ?? []).filter((o) => o.status === 'pending_review');
  const unread = useUnreadMail().data?.items ?? [];
  const nothing = !unread.length && !replies.length && !todo.length && !waiting.length && !due.length && !expiring.length && !toCheck.length;

  const firstName = session?.user.name.split(' ')[0];

  return (
    <div className="min-h-full">
      <PageHeader title="Today" subtitle={firstName ? `What needs you, ${firstName}.` : undefined} />
      <div className="max-w-5xl space-y-6 px-4 pb-10 sm:px-6">
        <UnreadMail />

        {!isLoading && nothing && (
          <p className="rounded-xl border border-slate-200 bg-white px-4 py-10 text-center text-slate-600">
            You are up to date. New requests and buyer replies appear here.
          </p>
        )}

        {replies.length > 0 && (
          <Block title="Buyers who answered">
            {replies.slice(0, 6).map((n) => {
              const d = describeNotice(n);
              return (
                <li key={n.id}>
                  <Link to={d.to} className={line}>
                    <span className="min-w-0">
                      <span className="font-semibold">{d.title}</span>
                      {d.detail && <span className="block truncate text-slate-600">{d.detail}</span>}
                    </span>
                    <span className="text-xs text-slate-500">{formatRelativeAge(n.createdAt)}</span>
                  </Link>
                </li>
              );
            })}
          </Block>
        )}

        {waiting.length > 0 && (
          <Block title="Waiting for your approval" more={{ to: '/approvals', label: `All ${waiting.length}` }}>
            {waiting.slice(0, 5).map((row) => (
              <li key={row.id} className="flex">
                <RequestRow row={row} />
              </li>
            ))}
          </Block>
        )}

        {todo.length > 0 && (
          <Block title="Quotes to finish" more={{ to: '/inbox', label: 'All requests' }}>
            {todo.slice(0, 8).map((row) => (
              <li key={row.id} className="flex">
                <RequestRow row={row} />
              </li>
            ))}
          </Block>
        )}

        {toCheck.length > 0 && (
          <Block title="Orders to check" more={{ to: '/orders', label: 'All orders' }}>
            {toCheck.slice(0, 5).map((o) => (
              <li key={o.id}>
                <Link to={`/orders/${o.id}`} className={line}>
                  <span className="font-semibold">{o.header?.source === 'buyer_acceptance'
                      ? `Accepted online${o.header.acceptedBy ? ` by ${o.header.acceptedBy}` : ''}`
                      : o.buyer_po_number
                        ? `Order ${o.buyer_po_number}`
                        : 'Order without a PO number'}</span>
                  {o.customer && <span className="text-slate-600">{o.customer.name}</span>}
                </Link>
              </li>
            ))}
          </Block>
        )}

        {due.length > 0 && (
          <Block title="Follow-ups ready to send" more={{ to: '/followups', label: 'All follow-ups' }}>
            {due.slice(0, 5).map((f) => (
              <li key={f.id}>
                <Link to="/followups" className={line}>
                  <span className="min-w-0 truncate font-semibold">{f.draft_subject ?? 'Follow-up'}</span>
                  <span className="text-xs text-slate-500">due {formatRelativeAge(f.due_at)} ago</span>
                </Link>
              </li>
            ))}
          </Block>
        )}

        {expiring.length > 0 && (
          <Block title="Prices about to run out">
            {expiring.map((q) => (
              <li key={q.id}>
                <Link to={`/quote/${q.id}/preview`} className={line}>
                  <span>
                    <span className="font-semibold">{q.quoteNumber}</span>
                    {q.customerName && `, ${q.customerName}`}
                  </span>
                  <span className="tabular-nums text-slate-600">
                    {formatMoney(q.total)}, valid until {q.validUntil}
                  </span>
                </Link>
              </li>
            ))}
          </Block>
        )}
      </div>
    </div>
  );
}
