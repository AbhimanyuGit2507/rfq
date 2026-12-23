import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertCircle, CheckCircle2, ExternalLink, XCircle } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, PageHeader, StatCard, useToast } from '../components/ui';
import { formatMoney, formatPct } from '../lib/format';

export function ApprovalsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['rfqs', 'awaiting_approval', ''],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          customerName: string | null;
          quoteNumber: string | null;
          quotationId: string | null;
          rowVersion: number;
          blendedMargin: string | null;
          total: string | null;
          criticalCount: number;
          warningCount: number;
          subject: string | null;
        }>;
      }>('/v1/rfqs?tab=awaiting_approval'),
  });

  const items = data?.items ?? [];
  const totalExposure = items.reduce((acc, i) => acc + Number(i.total ?? 0), 0);

  const decide = async (quotationId: string, rowVersion: number, action: 'approve' | 'reject') => {
    setBusyId(quotationId);
    try {
      await apiFetch(`/v1/quotes/${quotationId}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ rowVersion, note: notes[quotationId] ?? '' }),
      });
      notify('success', action === 'approve' ? 'Quote approved for sending' : 'Quote returned to draft');
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Decision failed');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Manager Approvals Queue"
        subtitle="Review quotes flagged for margin-floor breaches, credit limits, or low match confidence"
      />

      <div className="space-y-5 p-6">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard label="Pending Decisions" value={items.length} tone={items.length > 0 ? 'warning' : 'success'} />
          <StatCard label="Total Value Pending" value={formatMoney(totalExposure.toFixed(2))} />
          <StatCard
            label="Critical Alerts"
            value={items.reduce((acc, i) => acc + i.criticalCount, 0)}
            hint="Margin / credit policy violations"
          />
        </div>

        {isLoading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-400">
            Loading approvals...
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title="All caught up"
            description="There are no quotes waiting for manager exception approval right now."
          />
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <div
                key={item.id}
                className="flex flex-col justify-between gap-4 rounded-xl border border-slate-200/90 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)] lg:flex-row lg:items-center"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-slate-900">{item.quoteNumber}</span>
                    <span className="text-xs font-medium text-slate-700">
                      {item.customerName ?? 'Unknown Customer'}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-2 py-0.5 text-[11px] font-semibold text-red-700 ring-1 ring-inset ring-red-200">
                      <AlertCircle className="h-3 w-3" /> {item.criticalCount} critical
                    </span>
                    {item.blendedMargin !== null && (
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-mono text-slate-700">
                        Margin {formatPct(item.blendedMargin)}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500">
                    {item.subject} · Total <strong className="font-mono text-slate-900">{formatMoney(item.total)}</strong>
                  </div>
                  <Link
                    to={`/rfq/${item.id}`}
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline"
                  >
                    Inspect full workbench <ExternalLink className="h-3 w-3" />
                  </Link>
                </div>

                {item.quotationId && (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      placeholder="Approval or rejection note..."
                      value={notes[item.quotationId] ?? ''}
                      onChange={(e) => setNotes((p) => ({ ...p, [item.quotationId!]: e.target.value }))}
                      className="w-56 rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-blue-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={busyId === item.quotationId}
                      onClick={() => void decide(item.quotationId!, item.rowVersion, 'approve')}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" /> Approve
                    </button>
                    <button
                      type="button"
                      disabled={busyId === item.quotationId}
                      onClick={() => void decide(item.quotationId!, item.rowVersion, 'reject')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" /> Reject
                    </button>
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
