import React, { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CalendarClock, Copy, Download, PackageCheck, RefreshCw } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { useAuth } from '../lib/auth';
import { HexMark } from '../components/HexMark';
import { Modal, Problem } from '../components/Modal';
import { type Over, QuotedChart } from '../components/QuotedChart';
import { DataTable, EmptyState, Listed, Loading, LoadFailed, PageHeader, SectionCard, StatusBadge, Tabs, useToast } from '../components/ui';
import { daysText, formatDate, formatMinutes, formatMoney } from '../lib/format';
import { useList } from '../lib/list';
import { useMail } from '../lib/mail';
import { PastQuotesCard, ReplayCard } from './ReplayCard';

interface OrderListRow {
  id: string;
  buyer_po_number: string | null;
  header?: { source?: string; acceptedBy?: string | null };
  status: string;
  customer: { name: string } | null;
  created_at: string;
  differences: Array<{ id: string; resolved_at: string | null; severity: string }>;
}

export function OrdersPage() {
  const list = useList<OrderListRow>(['orders'], '/v1/orders');

  return (
    <div className="min-h-full">
      <PageHeader title="Orders" subtitle="Purchase orders and online acceptances, checked against the quote they answer." />
      <div className="page">
        <Listed
          list={list}
          what="orders"
          empty={
          <EmptyState
            icon={PackageCheck}
            title="No orders yet"
            description="When a buyer emails a purchase order, it appears here with every difference from your quote."
          />
          }
        >
          {(items) => (
          <DataTable label="Orders">
            <thead>
              <tr>
                <th>Order</th>
                <th className="hidden sm:table-cell">Customer</th>
                <th>Status</th>
                <th className="hidden md:table-cell">Against the quote</th>
                <th className="num hidden sm:table-cell">Received</th>
              </tr>
            </thead>
            <tbody>
              {items.map((o) => {
                const open = o.differences.filter((d) => !d.resolved_at).length;
                return (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/orders/${o.id}`} className="link font-semibold">
                        {o.header?.source === 'buyer_acceptance'
                          ? `Accepted online${o.header.acceptedBy ? ` by ${o.header.acceptedBy}` : ''}${o.buyer_po_number ? `, PO ${o.buyer_po_number}` : ''}`
                          : (o.buyer_po_number ?? 'No PO number')}
                      </Link>
                      <span className="block text-xs text-slate-600 sm:hidden">
                        {o.customer?.name ?? 'Customer not chosen'}, {formatDate(o.created_at)}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell">{o.customer?.name ?? 'Not chosen yet'}</td>
                    <td>
                      <StatusBadge value={o.status} />
                    </td>
                    <td className="hidden md:table-cell">
                      <span className="flex items-center gap-2">
                        <HexMark state={open ? 'open' : 'settled'} />
                        {open === 0 ? 'Agrees' : open === 1 ? '1 difference to resolve' : `${open} differences to resolve`}
                      </span>
                    </td>
                    <td className="num hidden text-slate-600 sm:table-cell">{formatDate(o.created_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
          )}
        </Listed>
      </div>
    </div>
  );
}

/** Why the reminders for a quote stopped. */
const STOPPED: Record<string, string> = {
  buyer_replied: 'The buyer answered',
  quote_revised: 'The quote was revised',
  po_linked: 'The buyer ordered',
  buyer_accepted_link: 'The buyer accepted the quote',
  outcome_set: 'The quote was decided',
};

const FOLLOWUP_TABS = [
  { id: 'drafted', label: 'Ready to send' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'sent', label: 'Sent' },
  { id: 'cancelled', label: 'Stopped' },
  { id: '', label: 'All' },
] as const;
type FollowupFilter = (typeof FOLLOWUP_TABS)[number]['id'];

const DONE = { skip: 'Follow-up skipped', 'mark-sent': 'Marked as sent' };

interface Followup {
  id: string;
  quotation_id: string;
  step: number;
  due_at: string;
  status: string;
  cancelled_reason: string | null;
  draft_subject: string | null;
  draft_body: string | null;
  quoteNumber: string | null;
  customerName: string | null;
  total: string | null;
}

export function FollowupsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const canSend = can('quote:send');
  const days = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<{ followup_days: number[] }>('/v1/settings') }).data?.followup_days;
  const canEdit = can('quote:edit');
  const [filter, setFilter] = useState<FollowupFilter>('drafted');
  const list = useList<Followup>(['followups', filter], `/v1/followups${filter ? `?status=${filter}` : ''}`);
  const [editing, setEditing] = useState<Followup | null>(null);

  const { data: mail } = useMail();
  const mailbox = mail?.account?.status === 'connected';
  const [sending, setSending] = useState<string | null>(null);

  const sendNow = async (id: string) => {
    setSending(id);
    try {
      await apiFetch(`/v1/followups/${id}/send`, { method: 'POST' });
      notify('success', 'Follow-up sent');
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The follow-up was not sent. Try again.');
    } finally {
      setSending(null);
    }
  };

  const act = async (id: string, action: keyof typeof DONE) => {
    try {
      await apiFetch(`/v1/followups/${id}/${action}`, { method: 'POST' });
      notify('success', DONE[action]);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The follow-up was not changed. Try again.');
    }
  };

  const runTick = async () => {
    try {
      const res = await apiFetch<{ drafted: number }>('/v1/followups/tick', { method: 'POST' });
      notify('success', res.drafted === 0 ? 'No follow-ups are due' : `Follow-ups drafted: ${res.drafted}`);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The drafts could not be written. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Follow-ups"
        subtitle={days?.length === 0 ? "No reminder emails are drafted. You can turn them on in Settings." : `Reminder emails drafted ${days ? daysText(days) : "after a quote is sent"}. They stop when the buyer replies or orders.`}
        actions={
          canSend && (
            <button type="button" onClick={() => void runTick()} className="btn">
              <RefreshCw className="h-3.5 w-3.5" /> Draft due follow-ups
            </button>
          )
        }
      />

      <div className="page space-y-5">
        <Tabs label="Follow-ups" items={FOLLOWUP_TABS} value={filter} onChange={setFilter} />

        <Listed
          list={list}
          what="follow-ups"
          empty={
          <EmptyState
            icon={CalendarClock}
            title={filter === 'drafted' ? 'Nothing to send' : 'No follow-ups here'}
            description="Mark a quote as sent and its follow-ups are scheduled for you."
          />
          }
        >
          {(items) => (
          <ul className="sheet divide-y divide-slate-200">
            {items.map((f) => {
              const open = f.status === 'drafted' || f.status === 'scheduled';
              return (
                <li key={f.id} className="px-4 py-4 sm:px-5">
                  <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                    <div className="min-w-0">
                      <Link to={`/quote/${f.quotation_id}/preview`} className="link font-semibold">
                        {f.quoteNumber ?? 'Open the quote'}
                      </Link>
                      <span className="ml-2">{f.customerName}</span>
                      <span className="block text-xs text-slate-600">
                        {f.total && `${formatMoney(f.total)}, `}day {f.step} after sending, {f.status === 'sent' ? 'was due' : 'due'} {formatDate(f.due_at)}
                        {f.status === 'cancelled' && f.cancelled_reason && `. ${STOPPED[f.cancelled_reason] ?? 'Stopped by hand'}.`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!open || f.status === 'scheduled' ? <StatusBadge value={f.status} /> : null}
                      {f.status === 'drafted' && canEdit && (
                        <button type="button" onClick={() => setEditing(f)} className="btn btn-quiet">
                          Edit
                        </button>
                      )}
                      {open && canSend && (
                        <button type="button" onClick={() => void act(f.id, 'skip')} className="btn btn-quiet">
                          Skip
                        </button>
                      )}
                      {f.draft_body && (
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(`${f.draft_subject ?? ''}\n\n${f.draft_body ?? ''}`);
                            notify('success', 'Follow-up copied');
                          }}
                          className="btn"
                        >
                          <Copy className="h-3.5 w-3.5" /> Copy
                        </button>
                      )}
                      {open && canSend && (
                        <button type="button" onClick={() => void act(f.id, 'mark-sent')} className="btn">
                          Mark as sent
                        </button>
                      )}
                      {f.status === 'drafted' && canSend && mailbox && (
                        <button type="button" disabled={sending === f.id} onClick={() => void sendNow(f.id)} className="btn btn-primary">
                          {sending === f.id ? 'Sending…' : 'Send now'}
                        </button>
                      )}
                    </div>
                  </div>
                  {f.draft_subject && (
                    <div className="mt-3 border-l-2 border-blue-200 pl-4">
                      <div className="font-semibold">{f.draft_subject}</div>
                      <div className="mt-1 max-w-prose whitespace-pre-wrap text-slate-700">{f.draft_body}</div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          )}
        </Listed>
      </div>
      {editing && <FollowupText followup={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

/** The wording of one reminder, before it goes out. */
function FollowupText({ followup, onClose }: { followup: Followup; onClose: () => void }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [subject, setSubject] = useState(followup.draft_subject ?? '');
  const [body, setBody] = useState(followup.draft_body ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch(`/v1/followups/${followup.id}`, { method: 'PATCH', body: JSON.stringify({ subject, body }) });
      notify('success', 'Follow-up saved');
      void qc.invalidateQueries({ queryKey: ['followups'] });
      onClose();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The text was not saved. Check your connection and try again.');
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Follow-up on ${followup.quoteNumber ?? 'the quote'}`} maxWidthClass="max-w-2xl">
      <Problem text={problem} />
      <form onSubmit={(e) => void save(e)} className="space-y-4">
        <label className="block">
          <span className="label">Subject</span>
          <input required maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} className="field" />
        </label>
        <label className="block">
          <span className="label">Message</span>
          <textarea required rows={10} maxLength={10_000} value={body} onChange={(e) => setBody(e.target.value)} className="field" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ReportsPage() {
  const [days, setDays] = useState('30');
  const { data, isError, refetch } = useQuery({
    queryKey: ['reports', 'executive', days],
    placeholderData: keepPreviousData,
    queryFn: () =>
      apiFetch<{
        rfqCount: number;
        quoteCount: number;
        approvedOrSentCount: number;
        medianTimeToDraftMins: number;
        winRate: number | null;
        untouchedLineShare: number | null;
        totalSentValue: string;
        avgBlendedMargin: number | null;
        llmCalls: string;
        llmCostUsd: string;
        over: Over;
      }>(`/v1/reports/executive?days=${days}`),
  });

  const { data: erpHealth } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });

  const erp = erpHealth?.provider && erpHealth.provider !== 'CSV' ? (erpHealth.provider === 'ODOO' ? 'Odoo' : 'QuickBooks Desktop') : null;

  return (
    <div className="min-h-full">
      <PageHeader
        title="Reports"
        actions={
          <>
            <select aria-label="Period" className="field w-auto py-1.5" value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="365">Last 12 months</option>
              <option value="0">All time</option>
            </select>
            <a href={`/v1/reports/executive?format=csv&days=${days}`} className="btn">
              <Download className="h-3.5 w-3.5" /> Download CSV
            </a>
          </>
        }
      />

      <div className="page space-y-5">
        {!data && (isError ? <LoadFailed what="the results" onRetry={() => void refetch()} /> : <Loading what="the results" />)}
        {data && (
          <section aria-label="Results" className="sheet">
            <dl className="grid divide-slate-200 max-sm:divide-y sm:grid-cols-2 lg:grid-cols-4 lg:divide-x">
              <Figure
                label="Quoted value"
                value={formatMoney(data.totalSentValue)}
                hint={data.avgBlendedMargin === null ? 'Margin unknown' : `${(data.avgBlendedMargin * 100).toFixed(1)}% average margin`}
              />
              <Figure
                label="Quotes approved or sent"
                value={data.approvedOrSentCount.toLocaleString()}
                hint={`${data.rfqCount.toLocaleString()} requests in, ${data.quoteCount.toLocaleString()} quotes drafted`}
              />
              <Figure
                label="Median time to draft"
                value={formatMinutes(Number(data.medianTimeToDraftMins))}
                hint="From email received to quote drafted"
              />
              <Figure
                label="Lines accepted without changes"
                value={data.untouchedLineShare === null ? 'No lines yet' : `${Math.round(data.untouchedLineShare * 100)}%`}
                hint={data.winRate === null ? 'No quotes won or lost yet' : `${Math.round(data.winRate * 100)}% of decided quotes won`}
              />
            </dl>
            <QuotedChart over={data.over} />
          </section>
        )}

        <ReplayCard />
        <PastQuotesCard />

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard
            title="ERP connection"
            action={
              <Link to="/settings" className="link">
                Change
              </Link>
            }
          >
            <p className="flex items-center gap-2">
              <HexMark state={!erpHealth ? 'open' : erp && !erpHealth.ok ? 'manager' : 'settled'} />
              <span className="font-semibold">{!erpHealth ? 'Not known at the moment' : erp ? `${erp}, ${erpHealth?.ok ? 'working' : 'not reachable'}` : 'Files only'}</span>
            </p>
            <p className="mt-2 text-slate-600">{erpHealth ? (erpHealth.message ?? 'Items and prices come from the files you add.') : 'The state of the connection has not been read.'}</p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="px-5 py-4">
      <dt className="text-slate-600">{label}</dt>
      <dd className="mt-0.5 text-xl font-semibold">{value}</dd>
      <dd className="text-xs text-slate-600">{hint}</dd>
    </div>
  );
}
