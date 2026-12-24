import React, { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ClipboardCheck, Clock, Copy, Download, RefreshCw } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, PageHeader, SectionCard, StatCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';
import { useMail } from '../lib/mail';
import { PastQuotesCard, ReplayCard } from './ReplayCard';

export function OrdersPage() {
  const { data, isLoading } = useQuery({
    queryKey: ['orders'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          buyer_po_number: string | null;
          header?: { source?: string; acceptedBy?: string | null };
          status: string;
          customer: { name: string } | null;
          created_at: string;
          differences: Array<{ id: string; resolved_at: string | null; severity: string }>;
        }>;
      }>('/v1/orders'),
  });

  const items = data?.items ?? [];

  return (
    <div className="min-h-full">
      <PageHeader
        title="Orders"
        subtitle="Purchase orders and online acceptances, checked against the quote they answer."
      />
      <div className="space-y-5 p-6">
        {isLoading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-400">
            Loading orders...
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={ClipboardCheck}
            title="No orders yet"
            description="When a buyer emails a purchase order, it appears here with every difference from your quote."
          />
        ) : (
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Order number</th>
                  <th className="px-4 py-2.5">Customer</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Differences to settle</th>
                  <th className="px-4 py-2.5">Received</th>
                  <th className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((o) => {
                  const openDiffs = o.differences.filter((d) => !d.resolved_at).length;
                  return (
                    <tr key={o.id} className="hover:bg-slate-50/70">
                      <td className="whitespace-nowrap px-4 py-3 font-semibold text-slate-900">
                        {o.header?.source === 'buyer_acceptance' ? `Accepted online${o.header.acceptedBy ? ` by ${o.header.acceptedBy}` : ''}` : (o.buyer_po_number ?? 'No PO number')}
                      </td>
                      <td className="px-4 py-3">{o.customer?.name ?? 'Not chosen yet'}</td>
                      <td className="px-4 py-3">
                        <StatusBadge value={o.status} />
                      </td>
                      <td className="px-4 py-3">
                        {openDiffs > 0 ? (
                          <span className="font-semibold text-amber-700 tabular-nums">{openDiffs}</span>
                        ) : (
                          <span className="font-medium text-emerald-700">None</span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-500 tabular-nums">
                        {new Date(o.created_at).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Link
                          to={`/orders/${o.id}`}
                          className="font-semibold text-blue-600 hover:underline"
                        >
                          Check order
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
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

export function FollowupsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [filter, setFilter] = useState<string>('');
  const { data } = useQuery({
    queryKey: ['followups', filter],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          quotation_id: string;
          step: number;
          due_at: string;
          status: string;
          cancelled_reason: string | null;
          draft_subject: string | null;
          draft_body: string | null;
        }>;
      }>(`/v1/followups${filter ? `?status=${filter}` : ''}`),
  });

  const items = data?.items ?? [];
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

  const act = async (id: string, action: 'skip' | 'cancel' | 'mark-sent') => {
    try {
      await apiFetch(`/v1/followups/${id}/${action}`, { method: 'POST' });
      notify('success', `Follow-up updated (${action})`);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Action failed');
    }
  };

  const runTick = async () => {
    try {
      const res = await apiFetch<{ drafted: number }>('/v1/followups/tick', { method: 'POST' });
      notify('success', res.drafted === 0 ? 'No follow-ups are due' : `Drafts written: ${res.drafted}`);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The drafts could not be written. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Follow-ups"
        subtitle="Drafts written 3, 7 and 14 days after a quote is sent. They stop when the buyer answers or orders."
        actions={
          <button
            type="button"
            onClick={() => void runTick()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Write due drafts
          </button>
        }
      />

      <div className="mx-auto max-w-5xl space-y-4 p-6">
        <div className="flex flex-wrap gap-1.5 border-b border-slate-200 pb-2">
          {[
            ['', 'All'],
            ['scheduled', 'Scheduled'],
            ['drafted', 'Ready to send'],
            ['sent', 'Sent'],
            ['cancelled', 'Cancelled'],
          ].map(([id, label]) => (
            <button
              key={id || 'all'}
              type="button"
              onClick={() => setFilter(id ?? '')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                filter === id ? 'bg-blue-600 text-white' : 'text-slate-600 hover:bg-slate-200/60'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {items.length === 0 ? (
          <EmptyState
            icon={Clock}
            title="No follow-ups here"
            description="Mark a quote as sent and its follow-ups are scheduled for you."
          />
        ) : (
          <div className="space-y-3 text-xs">
            {items.map((f) => (
              <div
                key={f.id}
                className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="rounded-md bg-blue-600 px-2 py-0.5 font-mono text-xs font-semibold text-white">
                      Day {f.step}
                    </span>
                    <span className="text-slate-500 tabular-nums">
                      Due {new Date(f.due_at).toLocaleDateString()}
                    </span>
                    <StatusBadge value={f.status} />
                    {f.status === 'cancelled' && f.cancelled_reason && (
                      <span className="text-slate-600">{STOPPED[f.cancelled_reason] ?? 'Stopped'}</span>
                    )}
                    <Link to={`/quote/${f.quotation_id}/preview`} className="font-medium text-blue-600 hover:underline">
                      Open the quote
                    </Link>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {f.draft_body && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(`${f.draft_subject ?? ''}\n\n${f.draft_body ?? ''}`);
                          notify('success', 'Follow-up draft copied');
                        }}
                        className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Copy className="h-3 w-3" /> Copy
                      </button>
                    )}
                    {f.status !== 'sent' && f.status !== 'cancelled' && (
                      <>
                        {f.status === 'drafted' && mailbox && (
                          <button
                            type="button"
                            disabled={sending === f.id}
                            onClick={() => void sendNow(f.id)}
                            className="rounded-lg bg-blue-600 px-2.5 py-1 font-semibold text-white hover:bg-blue-700"
                          >
                            {sending === f.id ? 'Sending…' : 'Send now'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void act(f.id, 'mark-sent')}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 hover:bg-slate-50"
                        >
                          I sent it myself
                        </button>
                        <button
                          type="button"
                          onClick={() => void act(f.id, 'skip')}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 hover:bg-slate-50"
                        >
                          Skip
                        </button>
                        <button
                          type="button"
                          onClick={() => void act(f.id, 'cancel')}
                          className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 font-medium text-red-700 hover:bg-red-100"
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {f.draft_subject && (
                  <div className="rounded-lg border border-slate-100 bg-slate-50 p-3 text-xs">
                    <div className="font-semibold text-slate-900">{f.draft_subject}</div>
                    <div className="mt-1 whitespace-pre-wrap text-slate-600 leading-relaxed">{f.draft_body}</div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function ReportsPage() {
  const [days, setDays] = useState('30');
  const { data } = useQuery({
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
      }>(`/v1/reports/executive?days=${days}`),
  });

  const { data: billing } = useQuery({
    queryKey: ['billing'],
    queryFn: () =>
      apiFetch<{
        plan: string;
        status: string;
        includedUnits: number;
        usedUnitsThisMonth: number;
        overageUnits: number;
        softWarning: boolean;
      }>('/v1/billing'),
  });

  const { data: erpHealth } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });

  const usagePct = billing ? Math.min(100, Math.round((billing.usedUnitsThisMonth / Math.max(1, billing.includedUnits)) * 100)) : 0;

  return (
    <div className="min-h-full">
      <PageHeader
        title="Reports"
        actions={<>
          <select aria-label="Period" className="field w-auto" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
            <option value="365">Last 12 months</option>
            <option value="0">Since the start</option>
          </select>
          <a
            href={`/v1/reports/executive?format=csv&days=${days}`}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" /> Download CSV
          </a>
        </>}
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6">
        {data && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label="Requests and quotes" value={`${data.rfqCount} in, ${data.quoteCount} quoted`} hint={`${data.approvedOrSentCount} approved or sent`} tone="accent" />
            <StatCard label="Usual time to a draft" value={Number(data.medianTimeToDraftMins) < 1 ? 'Under a minute' : `${data.medianTimeToDraftMins} min`} hint="From email to drafted quote" />
            <StatCard label="Lines nobody had to change" value={data.untouchedLineShare === null ? 'No lines yet' : `${Math.round(data.untouchedLineShare * 100)}%`} hint={data.winRate === null ? 'No quotes won or lost yet' : `${Math.round(data.winRate * 100)}% of decided quotes won`} />
            <StatCard label="Approved and sent" value={formatMoney(data.totalSentValue)} hint={data.avgBlendedMargin === null ? 'Margin not known' : `${(data.avgBlendedMargin * 100).toFixed(1)}% margin on average`} />
          </div>
        )}

        <ReplayCard />
        <PastQuotesCard />

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <SectionCard title="Plan">
            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">
                  <strong className="capitalize text-slate-900">{billing?.plan ?? 'pilot'}</strong>
                </span>
                <StatusBadge value={billing?.status ?? 'active'} />
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full rounded-full transition-all ${billing?.softWarning ? 'bg-amber-500' : 'bg-blue-600'}`}
                  style={{ width: `${usagePct}%` }}
                />
              </div>
              <div className="flex justify-between text-slate-500 tabular-nums">
                <span>
                  {billing?.usedUnitsThisMonth ?? 0} of {billing?.includedUnits ?? 300} documents this month
                </span>
                {Boolean(billing?.overageUnits) && <span>{billing!.overageUnits} over the plan</span>}
              </div>
              {data && (
                <div className="border-t border-slate-100 pt-2 text-xs text-slate-500 tabular-nums">
                  AI cost: <strong className="font-mono text-slate-700">${Number(data.llmCostUsd).toFixed(2)}</strong> for{' '}
                  <strong className="font-mono text-slate-700">{data.llmCalls}</strong> calls
                </div>
              )}
            </div>
          </SectionCard>

          <SectionCard
            title="ERP connection"
            action={
              <Link to="/settings" className="text-xs font-medium text-blue-600 hover:underline">
                Change
              </Link>
            }
          >
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Connected to</span>
                <span className="font-mono font-semibold text-slate-900">{erpHealth?.provider && erpHealth.provider !== 'CSV' ? erpHealth.provider : 'Nothing yet'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Status</span>
                <span>{!erpHealth?.provider || erpHealth.provider === 'CSV' ? 'Files only' : erpHealth.ok ? 'Working' : 'Not reachable'}</span>
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5 text-slate-600">{erpHealth?.message ?? 'Connected'}</div>
            </div>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
