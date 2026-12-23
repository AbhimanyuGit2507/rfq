import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { useParams } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, ClipboardCheck, Clock, Copy, Download, ExternalLink, RefreshCw, UploadCloud } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, PageHeader, SectionCard, StatCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';

export function OrdersPage() {
  const { data, isLoading } = useQuery({
    queryKey: ['orders'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          buyer_po_number: string | null;
          status: string;
          created_at: string;
          differences: Array<{ id: string; resolved_at: string | null; severity: string }>;
        }>;
      }>('/v1/orders'),
  });

  const items = data?.items ?? [];
  const pendingCount = items.filter((o) => o.status === 'pending_review').length;
  const openDiffsTotal = items.reduce((acc, o) => acc + o.differences.filter((d) => !d.resolved_at).length, 0);

  return (
    <div className="min-h-full">
      <PageHeader
        title="Order Desk (PO Verification)"
        subtitle="Compare inbound buyer purchase orders against sent quotes before writing Sales Orders to ERP"
      />
      <div className="space-y-5 p-6">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard label="Inbound Orders" value={items.length} tone="accent" />
          <StatCard label="Awaiting Review" value={pendingCount} tone={pendingCount > 0 ? 'warning' : 'success'} />
          <StatCard label="Open Discrepancies" value={openDiffsTotal} hint="Price, qty, or ship-to deltas" />
        </div>

        {isLoading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-400">
            Loading orders...
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={ClipboardCheck}
            title="No inbound purchase orders"
            description="Purchase orders received via email or Graph/Gmail webhooks are automatically matched and compared here."
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">PO #</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Open Diffs</th>
                  <th className="px-4 py-2.5">Received</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((o) => {
                  const openDiffs = o.differences.filter((d) => !d.resolved_at).length;
                  return (
                    <tr key={o.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono font-semibold text-slate-900">
                        {o.buyer_po_number ?? o.id.slice(0, 8)}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge value={o.status} />
                      </td>
                      <td className="px-4 py-3">
                        {openDiffs > 0 ? (
                          <span className="font-semibold text-amber-700 tabular-nums">{openDiffs} open</span>
                        ) : (
                          <span className="font-medium text-emerald-700">0 open</span>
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
                          Review PO →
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

export function OrderReviewPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);

  const { data } = useQuery({
    queryKey: ['order', id],
    queryFn: () =>
      apiFetch<{
        id: string;
        buyer_po_number: string | null;
        status: string;
        linkedQuote: { id: string; quote_number: string; rfq_id: string | null; status: string } | null;
        lines: Array<{ id: string; line_no: number; raw_text: string; qty: string | null; uom: string | null; unit_price: string | null }>;
        differences: Array<{ id: string; kind: string; severity: string; resolved_at: string | null; message: string; resolution: string | null }>;
      }>(`/v1/orders/${id}`),
  });

  if (!data) return <div className="p-8 text-xs text-slate-500">Loading purchase order...</div>;

  const resolve = async (diffId: string, resolution: string) => {
    try {
      await apiFetch(`/v1/orders/${id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ diffId, resolution }),
      });
      notify('success', `Discrepancy marked: ${resolution}`);
      void qc.invalidateQueries({ queryKey: ['order', id] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to resolve difference');
    }
  };

  const approve = async () => {
    setBusy(true);
    try {
      await apiFetch(`/v1/orders/${id}/approve`, { method: 'POST' });
      notify('success', 'Purchase order approved; quote marked won');
      void qc.invalidateQueries({ queryKey: ['order', id] });
      void qc.invalidateQueries({ queryKey: ['orders'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Approval failed');
    } finally {
      setBusy(false);
    }
  };

  const writeErp = async () => {
    setBusy(true);
    try {
      const res = await apiFetch<{ status: string; erp_reference?: string }>(`/v1/orders/${id}/write`, { method: 'POST' });
      notify('success', `ERP Sales Order: ${res.status}${res.erp_reference ? ` (${res.erp_reference})` : ''}`);
      void qc.invalidateQueries({ queryKey: ['order', id] });
      void qc.invalidateQueries({ queryKey: ['orders'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'ERP Sales Order write failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title={`Purchase Order ${data.buyer_po_number ?? data.id.slice(0, 8)}`}
        subtitle={
          data.linkedQuote
            ? `Linked to Quote ${data.linkedQuote.quote_number}`
            : 'No quote automatically linked'
        }
        actions={
          <>
            <Link
              to="/orders"
              className="flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </Link>
            {data.linkedQuote && (
              <Link
                to={`/quote/${data.linkedQuote.id}/preview`}
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50"
              >
                {data.linkedQuote.quote_number} <ExternalLink className="h-3 w-3" />
              </Link>
            )}
            <StatusBadge value={data.status} />
            {data.status === 'pending_review' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void approve()}
                className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> Approve PO
              </button>
            )}
            {data.status === 'approved' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void writeErp()}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <UploadCloud className="h-3.5 w-3.5" /> Write Sales Order to ERP
              </button>
            )}
          </>
        }
      />

      <div className="mx-auto max-w-5xl space-y-5 p-6">
        <SectionCard
          title={`Comparison Differences (${data.differences.length})`}
          subtitle="Resolve critical variances before approving order conversion"
        >
          {data.differences.length === 0 ? (
            <div className="text-xs font-medium text-emerald-700">Clean match against linked quote.</div>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {data.differences.map((d) => (
                <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        d.severity === 'critical'
                          ? 'bg-red-50 text-red-700'
                          : d.severity === 'warning'
                            ? 'bg-amber-50 text-amber-800'
                            : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {d.kind}
                    </span>
                    <span className="text-slate-800">{d.message}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <StatusBadge value={d.resolved_at ? d.resolution ?? 'resolved' : 'pending_review'} />
                    {!d.resolved_at && (
                      <>
                        <button
                          type="button"
                          onClick={() => void resolve(d.id, 'accept_po')}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Accept PO Terms
                        </button>
                        <button
                          type="button"
                          onClick={() => void resolve(d.id, 'waive')}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 font-medium text-slate-500 hover:bg-slate-50"
                        >
                          Waive
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </SectionCard>

        <SectionCard title="PO Line Items">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Description</th>
                <th className="px-3 py-2 text-right">Qty / UOM</th>
                <th className="px-3 py-2 text-right">PO Unit Price</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.lines.map((l) => (
                <tr key={l.id}>
                  <td className="px-3 py-2.5 font-mono text-slate-500">{l.line_no}</td>
                  <td className="px-3 py-2.5 text-slate-800">{l.raw_text}</td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                    {l.qty ?? '—'} {l.uom ?? ''}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                    {l.unit_price ? formatMoney(l.unit_price) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </SectionCard>
      </div>
    </div>
  );
}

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
          draft_subject: string | null;
          draft_body: string | null;
        }>;
      }>(`/v1/followups${filter ? `?status=${filter}` : ''}`),
  });

  const items = data?.items ?? [];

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
      notify('success', `Generated ${res.drafted} due follow-up draft(s)`);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to run follow-up tick');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Quote Follow-ups"
        subtitle="Automated Day-3, Day-7, and Day-14 check-ins cancelled automatically when buyers accept or submit POs"
        actions={
          <button
            type="button"
            onClick={() => void runTick()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Generate Due Drafts
          </button>
        }
      />

      <div className="mx-auto max-w-5xl space-y-4 p-6">
        <div className="flex flex-wrap gap-1.5 border-b border-slate-200 pb-2">
          {[
            ['', 'All'],
            ['scheduled', 'Scheduled'],
            ['drafted', 'Drafted Ready'],
            ['sent', 'Sent'],
            ['cancelled', 'Cancelled'],
          ].map(([id, label]) => (
            <button
              key={id || 'all'}
              type="button"
              onClick={() => setFilter(id ?? '')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                filter === id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-200/60'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {items.length === 0 ? (
          <EmptyState
            icon={Clock}
            title="No follow-ups in this view"
            description="Follow-ups are scheduled automatically when you mark an approved quote as Sent."
          />
        ) : (
          <div className="space-y-3 text-xs">
            {items.map((f) => (
              <div
                key={f.id}
                className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="rounded-md bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
                      Day {f.step}
                    </span>
                    <span className="text-slate-500 tabular-nums">
                      Due {new Date(f.due_at).toLocaleDateString()}
                    </span>
                    <StatusBadge value={f.status} />
                    <Link to={`/quote/${f.quotation_id}/preview`} className="font-medium text-blue-600 hover:underline">
                      Open Quote →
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
                        <button
                          type="button"
                          onClick={() => void act(f.id, 'mark-sent')}
                          className="rounded-lg bg-blue-600 px-2.5 py-1 font-semibold text-white hover:bg-blue-700"
                        >
                          Mark Sent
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
  const { data } = useQuery({
    queryKey: ['reports', 'executive'],
    queryFn: () =>
      apiFetch<{
        rfqCount: number;
        quoteCount: number;
        approvedOrSentCount: number;
        medianTimeToDraftMins: number;
        winRate: number;
        lineAccuracy: number;
        totalSentValue: string;
        avgBlendedMargin: number;
        llmCalls: string;
        llmCostUsd: string;
      }>('/v1/reports/executive'),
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
        title="Insights & Commercial Operations"
        subtitle="Throughput, quote accuracy, win rates, AI unit costs, and plan metering"
        actions={
          <a
            href="/v1/reports/executive?format=csv"
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" /> Export Executive CSV
          </a>
        }
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6">
        {data && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard label="RFQs / Quotes" value={`${data.rfqCount} / ${data.quoteCount}`} hint={`${data.approvedOrSentCount} approved or sent`} tone="accent" />
            <StatCard label="Median Draft Speed" value={`${data.medianTimeToDraftMins} min`} hint="Intake to quote ready" />
            <StatCard label="Win Rate / Auto-Match" value={`${Math.round(data.winRate * 100)}% / ${Math.round(data.lineAccuracy * 100)}%`} tone="success" />
            <StatCard label="Sent Quote Volume" value={formatMoney(data.totalSentValue)} hint={`Avg margin ${(data.avgBlendedMargin * 100).toFixed(1)}%`} />
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <SectionCard title="Plan Usage & Billing" subtitle="Monthly document unit consumption">
            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">
                  Current Plan: <strong className="uppercase text-slate-900">{billing?.plan ?? 'pilot'}</strong>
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
                  {billing?.usedUnitsThisMonth ?? 0} / {billing?.includedUnits ?? 300} units ({usagePct}%)
                </span>
                <span>Overage: {billing?.overageUnits ?? 0}</span>
              </div>
              {data && (
                <div className="border-t border-slate-100 pt-2 text-[11px] text-slate-500 tabular-nums">
                  AI Pipeline Spend: <strong className="font-mono text-slate-700">${data.llmCostUsd}</strong> across{' '}
                  <strong className="font-mono text-slate-700">{data.llmCalls}</strong> LLM calls
                </div>
              )}
            </div>
          </SectionCard>

          <SectionCard
            title="ERP Connector Health"
            action={
              <Link to="/settings" className="text-xs font-medium text-blue-600 hover:underline">
                Configure →
              </Link>
            }
          >
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Active Provider</span>
                <span className="font-mono font-semibold text-slate-900">{erpHealth?.provider ?? 'CSV Standalone'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600">Status</span>
                <StatusBadge value={erpHealth?.ok ? 'SUCCESS' : 'FAILED'} />
              </div>
              <div className="rounded-lg bg-slate-50 p-2.5 text-slate-600">{erpHealth?.message ?? 'Connected'}</div>
            </div>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
