import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { HexMark } from '../components/HexMark';
import { EmptyState, Loading, PageHeader, useToast } from '../components/ui';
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
          version: number;
          blendedMargin: string | null;
          total: string | null;
          criticalCount: number;
          reasons: string[];
          subject: string | null;
        }>;
      }>('/v1/rfqs?tab=awaiting_approval'),
  });

  const items = data?.items ?? [];

  const decide = async (quotationId: string, shown: { version: number; rowVersion: number }, action: 'approve' | 'reject') => {
    setBusyId(quotationId);
    try {
      await apiFetch(`/v1/quotes/${quotationId}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ ...shown, note: notes[quotationId] ?? '' }),
      });
      notify('success', action === 'approve' ? 'Quote approved' : 'Sent back to the rep');
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The decision was not saved. Try again.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Approvals" subtitle="Quotes a rep finished that go below your margin, above your limit for a total or over a customer’s credit, or offer something other than what was asked for." />

      <div className="page">
        {isLoading ? (
          <Loading what="approvals" />
        ) : items.length === 0 ? (
          <EmptyState icon={CheckCircle2} title="Nothing waiting for you" description="Quotes that need a manager appear here with the reason." />
        ) : (
          <ul className="space-y-4">
            {items.map((item) => (
              <li key={item.id} className="sheet px-5 py-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-6">
                  <Link to={`/rfq/${item.id}`} className="link text-base font-semibold">
                    {item.subject || item.quoteNumber}
                  </Link>
                  <span className="tabular-nums">
                    <span className="font-semibold">{formatMoney(item.total)}</span>
                    {item.blendedMargin !== null && <span className="text-slate-600">, {formatPct(item.blendedMargin)} margin</span>}
                  </span>
                </div>
                <div className="text-sm text-slate-600">
                  {item.customerName ?? 'Customer not chosen'}, {item.quoteNumber}
                </div>
                <ul className="mt-3 space-y-1.5">
                  {item.reasons.map((reason) => (
                    <li key={reason} className="flex items-start gap-2 text-sm">
                      <HexMark state="manager" className="mt-0.5 h-4 w-4" />
                      {reason}
                    </li>
                  ))}
                </ul>
                {item.quotationId && (
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <input
                      aria-label={`Note on ${item.quoteNumber}`}
                      placeholder="Note to the rep (optional)"
                      value={notes[item.quotationId] ?? ''}
                      onChange={(e) => setNotes((p) => ({ ...p, [item.quotationId!]: e.target.value }))}
                      className="field max-w-sm flex-1 py-1.5"
                    />
                    <button
                      type="button"
                      disabled={busyId === item.quotationId}
                      onClick={() => void decide(item.quotationId!, { version: item.version, rowVersion: item.rowVersion }, 'approve')}
                      className="btn btn-primary"
                    >
                      Approve quote
                    </button>
                    <button
                      type="button"
                      disabled={busyId === item.quotationId}
                      onClick={() => void decide(item.quotationId!, { version: item.version, rowVersion: item.rowVersion }, 'reject')}
                      className="btn"
                    >
                      Send back
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
