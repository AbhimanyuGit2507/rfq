import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CircleCheck } from 'lucide-react';
import { apiFetch } from '../api/client';
import { describeNotice, type Notice, useMarkRead, useNotices } from '../components/Notifications';
import { type InboxItem, RequestRow } from '../components/RequestRow';
import { HexMark } from '../components/HexMark';
import { FirstSteps } from '../components/FirstSteps';
import { UnreadMail, useUnreadMail } from '../components/UnreadMail';
import { EmptyState, Loading, LoadFailed, PageHeader } from '../components/ui';
import { useAuth } from '../lib/auth';
import { useSetup } from '../lib/setup';
import { formatDate, formatMoney, formatRelativeAge } from '../lib/format';

function Block({ title, more, children }: { title: string; more?: { to: string; label: string }; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {more && (
          <Link to={more.to} className="link shrink-0">
            {more.label}
          </Link>
        )}
      </div>
      <ul className="sheet divide-y divide-slate-200">{children}</ul>
    </section>
  );
}

interface OrderRow {
  id: string;
  status: string;
  buyer_po_number?: string | null;
  customer?: { name: string } | null;
  header?: { source?: string; acceptedBy?: string | null };
  differences: Array<{ resolved_at: string | null }>;
}
const differences = (o: OrderRow) => o.differences.filter((d) => !d.resolved_at).length;

const line = 'flex flex-wrap items-baseline justify-between gap-x-4 px-4 py-3 -outline-offset-2 hover:bg-blue-50 sm:px-5';

function News({ title, items }: { title: string; items: Notice[] }) {
  const read = useMarkRead();
  if (!items.length) return null;
  return (
    <Block title={title}>
      {items.slice(0, 6).map((n) => {
        const d = describeNotice(n);
        return (
          <li key={n.id}>
            <Link to={d.to} onClick={() => void read([n.id])} className={line}>
              <span className="min-w-0">
                <span className="font-semibold">{d.title}</span>
                {d.detail && <span className="block truncate text-slate-600">{d.detail}</span>}
              </span>
              <span className="text-xs text-slate-500">{formatRelativeAge(n.createdAt)} ago</span>
            </Link>
          </li>
        );
      })}
    </Block>
  );
}

/** What needs this person now, most urgent first. Empty sections are left out. */
export function TodayPage() {
  const { session, can } = useAuth();
  const noticesQuery = useNotices();
  const requestsQuery = useQuery({
    queryKey: ['rfqs', 'to_review', 'today'],
    queryFn: () => apiFetch<{ items: InboxItem[] }>('/v1/rfqs?tab=to_review&limit=100'),
  });
  const approvalsQuery = useQuery({
    queryKey: ['rfqs', 'awaiting_approval', 'badge'],
    queryFn: () => apiFetch<{ items: InboxItem[] }>('/v1/rfqs?tab=awaiting_approval'),
    enabled: can('quote:approve_exceptions'),
  });
  const staleQuery = useQuery({
    queryKey: ['today', 'stale'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; quoteNumber: string; customerName: string | null; total: string | null; validUntil: string }> }>(
        '/v1/today/stale-quotes',
      ),
  });
  const followupsQuery = useQuery({
    queryKey: ['followups', 'drafted'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; quotation_id: string; draft_subject: string | null; due_at: string }> }>(
        '/v1/followups?status=drafted',
      ),
  });
  const ordersQuery = useQuery({
    queryKey: ['orders', 'badge'],
    queryFn: () => apiFetch<{ items: OrderRow[] }>('/v1/orders?status=open'),
  });
  const all = [requestsQuery, staleQuery, followupsQuery, ordersQuery, noticesQuery, ...(can('quote:approve_exceptions') ? [approvalsQuery] : [])];
  // What did not load is not the same as nothing being there.
  const failed = all.filter((q) => q.isError && !q.data);
  const loading = all.some((q) => q.isLoading);
  const [notices, requests, approvals, stale, followups, orders] = [noticesQuery.data, requestsQuery.data, approvalsQuery.data, staleQuery.data, followupsQuery.data, ordersQuery.data];
  const news = (notices?.items ?? []).filter((n) => !n.readAt);
  const replies = news.filter((n) => n.kind.startsWith('buyer.'));
  // What a colleague did that this person has to know about. An approval asked for is in the list below anyway.
  const fromTeam = news.filter((n) => ['rfq.assigned', 'work.handed_over', 'quote.approved', 'quote.sent_back'].includes(n.kind));
  const money = news.filter((n) => n.kind.startsWith('money.'));
  // Purchase orders are listed as orders to check. A rep sees their own work and what nobody has taken; a manager's list is the same, so it stays short.
  const todo = (requests?.items ?? []).filter((r) => r.intent !== 'PURCHASE_ORDER' && (!r.ownerUserId || r.ownerUserId === session?.user.id));
  const waiting = approvals?.items ?? [];
  const due = followups?.items ?? [];
  const expiring = stale?.items ?? [];
  const toCheck = orders?.items ?? [];
  const unread = useUnreadMail().data?.items ?? [];
  const nothing = !unread.length && !replies.length && !fromTeam.length && !money.length && !todo.length && !waiting.length && !due.length && !expiring.length && !toCheck.length;

  // Before the first request there is only the setup to do.
  const notStarted = useSetup().steps.some((s) => s.id === 'request' && !s.done);

  const firstName = session?.user.name.split(' ')[0];

  return (
    <div className="min-h-full">
      <PageHeader title="Today" subtitle={!can('quote:edit') ? 'Open work across your company.' : firstName ? `What needs your attention, ${firstName}.` : undefined} />
      <div className="page space-y-6">
        <UnreadMail />
        <FirstSteps />

        {failed.length > 0 && <LoadFailed what={failed.length === all.length ? 'your work' : 'part of your work'} onRetry={() => failed.forEach((q) => void q.refetch())} />}
        {loading && nothing && !failed.length && <Loading what="your work" />}
        {!loading && !failed.length && nothing && !notStarted && (
          <EmptyState icon={CircleCheck} title="You’re all caught up" description="New requests and buyer replies appear here." />
        )}

        <News title="Buyer replies" items={replies} />
        <News title="From your team" items={fromTeam} />
        <News title="ERP exceptions" items={money} />

        {waiting.length > 0 && (
          <Block title="Waiting for your approval" more={{ to: '/inbox?tab=awaiting_approval', label: 'All approvals' }}>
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
          <Block title="Orders to finish" more={{ to: '/orders', label: 'All orders' }}>
            {toCheck.slice(0, 5).map((o) => (
              <li key={o.id}>
                <Link to={`/orders/${o.id}`} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3 -outline-offset-2 hover:bg-blue-50 sm:px-5">
                  <HexMark state={differences(o) || o.status === 'approved' ? 'open' : 'settled'} className="h-5 w-5" />
                  <span className="min-w-0">
                    <span className="block truncate font-semibold">
                      {o.header?.source === 'buyer_acceptance'
                        ? `Accepted online${o.header.acceptedBy ? ` by ${o.header.acceptedBy}` : ''}${o.buyer_po_number ? `, PO ${o.buyer_po_number}` : ''}`
                        : o.buyer_po_number
                          ? `Order ${o.buyer_po_number}`
                          : 'Order without a PO number'}
                    </span>
                    <span className="block truncate text-xs text-slate-600">{o.customer?.name ?? 'Customer not chosen'}</span>
                  </span>
                  <span className={differences(o) || o.status === 'approved' ? 'font-semibold' : 'text-slate-600'}>
                    {o.status === 'approved' ? 'Not in the ERP yet' : differences(o) ? `${differences(o)} ${differences(o) === 1 ? 'difference' : 'differences'} to resolve` : 'Agrees with the quote'}
                  </span>
                </Link>
              </li>
            ))}
          </Block>
        )}

        {due.length > 0 && (
          <Block title="Follow-ups ready to send" more={{ to: '/inbox?tab=followups', label: 'All follow-ups' }}>
            {due.slice(0, 5).map((f) => (
              <li key={f.id}>
                <Link to="/inbox?tab=followups" className={line}>
                  <span className="min-w-0 truncate font-semibold">{f.draft_subject ?? 'Follow-up'}</span>
                  <span className="text-xs text-slate-500">due {formatRelativeAge(f.due_at)} ago</span>
                </Link>
              </li>
            ))}
          </Block>
        )}

        {expiring.length > 0 && (
          <Block title="Quotes about to expire">
            {expiring.map((q) => (
              <li key={q.id}>
                <Link to={`/quote/${q.id}/preview`} className={line}>
                  <span>
                    <span className="font-semibold">{q.quoteNumber}</span>
                    {q.customerName && `, ${q.customerName}`}
                  </span>
                  <span className="tabular-nums text-slate-600">
                    {formatMoney(q.total)}, valid until {formatDate(q.validUntil)}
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
