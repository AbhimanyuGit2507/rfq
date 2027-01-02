import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { PageHeader, SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { activityName } from '../lib/words';

/** What people did here, and work that did not go through. */
export function ActivityPage() {
  const qc = useQueryClient();
  const canRunAgain = useAuth().can('admin:replay');
  const { notify } = useToast();
  const { data: failed } = useQuery({
    queryKey: ['admin', 'failed-jobs'],
    queryFn: () => apiFetch<{ items: Array<{ queue: string; jobId: string; name: string; failedReason: string }> }>('/v1/admin/failed-jobs'),
    enabled: canRunAgain,
  });
  const retry = useMutation({
    mutationFn: (j: { queue: string; jobId: string }) =>
      apiFetch(`/v1/admin/failed-jobs/${j.queue}/${encodeURIComponent(j.jobId)}/retry`, { method: 'POST' }),
    onSuccess: () => notify('success', 'Retrying'),
    onError: (err) => notify('error', err instanceof ApiError ? err.message : 'Could not reach the server'),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'failed-jobs'] }),
  });
  const { data: audit } = useQuery({
    queryKey: ['admin', 'audit'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; action: string; entity: string; at: string; who: string | null; about: string | null }> }>('/v1/audit'),
  });

  return (
    <div className="min-h-full">
      <PageHeader title="Activity" subtitle="Who did what in your workspace." />

      <div className="page space-y-5">
        {Boolean(failed?.items.length) && (
          <SectionCard title="Did not go through" subtitle="It was tried several times. Try again, and tell us if it keeps failing.">
            <div className="space-y-1.5 text-xs text-red-700">
              {failed!.items.map((j) => (
                <div key={`${j.queue}/${j.jobId}`} className="flex items-start justify-between gap-3 rounded-lg bg-red-50 px-3 py-2">
                  <span className="min-w-0 break-words">
                    {j.name}: {j.failedReason}
                  </span>
                  <button type="button" className="btn shrink-0" disabled={retry.isPending} onClick={() => retry.mutate(j)}>
                    Try again
                  </button>
                </div>
              ))}
            </div>
          </SectionCard>
        )}

        <SectionCard>
          <div className="divide-y divide-slate-100">
            {audit?.items.slice(0, 100).map((e) => (
              <div key={e.id} className="flex items-baseline justify-between gap-4 py-2">
                <span>
                  {activityName(e.action)}
                  {e.about && ` (${e.about})`}
                  {e.who && <span className="text-slate-600">, by {e.who}</span>}
                </span>
                <span className="text-xs text-slate-600 tabular-nums">{formatDateTime(e.at)}</span>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
