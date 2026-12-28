import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { useAuth } from '../lib/auth';
import { DEFAULT_COST_STALE_DAYS, DEFAULT_MARGIN_FLOOR } from '@cd/contracts';
import { ErpSettingsSection } from './ErpSettings';
import { MailAddresses } from './MailAddresses';
import { QuotingDefaults, type QuotingSettings } from './QuotingDefaults';
import { WorkspaceData } from './WorkspaceData';
import { AssistantTexts } from './AssistantTexts';
import { CompanyDetails } from './CompanyDetails';
import { HexMark } from '../components/HexMark';
import { PageHeader, SectionCard, useToast } from '../components/ui';
import { formatDateTime, usualSign } from '../lib/format';
import { activityName, meterName } from '../lib/words';

const asPercent = (share: string) => String(Number((Number(share) * 100).toFixed(2)));

export function SettingsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [marginFloorDraft, setMarginFloorDraft] = useState('');
  const [approvalTotal, setApprovalTotal] = useState('');
  const [askNoCost, setAskNoCost] = useState(false);
  const [staleDays, setStaleDays] = useState('');
  const { can } = useAuth();

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: () =>
      apiFetch<QuotingSettings>('/v1/settings'),
  });
  const { data: thresholds } = useQuery({
    queryKey: ['thresholds'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; key: string; scope: string; value: string }> }>('/v1/thresholds'),
  });
  // The sections above grow while they load, so a link to one of them is followed after that.
  const { hash } = useLocation();
  useEffect(() => {
    if (!settings || !hash) return;
    const t = setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' }), 300);
    return () => clearTimeout(t);
  }, [Boolean(settings), hash]);

  useEffect(() => {
    const mf = thresholds?.items.find((t) => t.scope === 'tenant' && t.key === 'margin.floor') ??
      thresholds?.items.find((t) => t.key === 'margin_floor');
    const total = thresholds?.items.find((t) => t.scope === 'tenant' && t.key === 'approval.total')?.value;
    if (thresholds) {
      setMarginFloorDraft(asPercent(mf?.value ?? DEFAULT_MARGIN_FLOOR));
      setApprovalTotal(Number(total ?? 0) > 0 ? total! : '');
      setAskNoCost(thresholds.items.some((t) => t.scope === 'tenant' && t.key === 'approval.no_cost' && t.value === 'true'));
      setStaleDays(thresholds.items.find((t) => t.scope === 'tenant' && t.key === 'cost.stale.days')?.value ?? String(DEFAULT_COST_STALE_DAYS));
    }
  }, [thresholds]);

  const saveThreshold = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/thresholds', {
        method: 'PATCH',
        body: JSON.stringify({
          items: [
            { key: 'margin.floor', scope: 'tenant', scopeRef: '', value: String(Number((Number(marginFloorDraft) / 100).toFixed(4))) },
            { key: 'approval.total', scope: 'tenant', scopeRef: '', value: approvalTotal.trim() || '0' },
            { key: 'approval.no_cost', scope: 'tenant', scopeRef: '', value: String(askNoCost) },
            { key: 'cost.stale.days', scope: 'tenant', scopeRef: '', value: staleDays.trim() },
          ],
        }),
      });
      notify('success', 'Approval rules saved');
      void qc.invalidateQueries({ queryKey: ['thresholds'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rules were not saved. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Settings" />

      <div className="page space-y-5">
        <CompanyDetails />
        <AssistantTexts />

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <QuotingDefaults settings={settings} />

          <SectionCard id="approval" title="Approval rules" subtitle="A quote needs a manager’s approval when one of these limits is passed.">
            <form onSubmit={saveThreshold} className="space-y-3">
              <div>
                <label className="label" htmlFor="margin-floor">
                  Minimum line margin (%)
                </label>
                <input id="margin-floor" type="number" min="0" max="99" step="0.1" required value={marginFloorDraft} onChange={(e) => setMarginFloorDraft(e.target.value)} className="field" />
              </div>
              <div>
                <label className="label" htmlFor="approval-total">
                  Maximum quote total without approval ({usualSign()})
                </label>
                <input id="approval-total" type="number" min="0" step="0.01" placeholder="No limit" value={approvalTotal} onChange={(e) => setApprovalTotal(e.target.value)} className="field" />
              </div>
              <div>
                <label className="label" htmlFor="stale-days">
                  Warn when a cost is older than (days)
                </label>
                <input id="stale-days" type="number" min="1" step="1" required value={staleDays} onChange={(e) => setStaleDays(e.target.value)} className="field" />
              </div>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={askNoCost} onChange={(e) => setAskNoCost(e.target.checked)} />
                <span>
                  Also ask when an item’s cost is not known
                  <span className="block text-xs text-slate-600">Without a cost, the margin on that line cannot be checked.</span>
                </span>
              </label>
              <button type="submit" className="btn btn-primary">
                Save rules
              </button>
            </form>
          </SectionCard>
        </div>

        {can('admin:connectors') && <ErpSettingsSection />}

        {can('admin:mailboxes') && <MailAddresses />}

        <WorkspaceData />
      </div>
    </div>
  );
}

/** 2026-12 as December 2026. */
const monthOf = (period: string) =>
  /^\d{4}-\d{2}$/.test(period) ? new Date(`${period}-15T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : period;

function Service({ name, state }: { name: string; state: string | undefined }) {
  const said = state === undefined ? 'Checking…' : state === 'ok' ? 'Running' : 'Not running';
  return (
    <div className="flex items-center gap-3 px-5 py-4">
      {state !== undefined && <HexMark state={state === 'ok' ? 'settled' : 'manager'} label={said} className="h-5 w-5" />}
      <span>
        <span className="block font-semibold">{name}</span>
        <span className="block text-xs text-slate-600">{said}</span>
      </span>
    </div>
  );
}

export function AdminPage() {
  const qc = useQueryClient();
  const canRunAgain = useAuth().can('admin:replay');
  const { notify } = useToast();
  const { data: health } = useQuery({
    queryKey: ['admin', 'health'],
    queryFn: () => apiFetch<{ db: string; redis: string; sidecar: string }>('/v1/admin/health'),
  });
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
  const { data: usage } = useQuery({
    queryKey: ['admin', 'usage'],
    queryFn: () => apiFetch<{ meters: Array<{ period: string; metric: string; value: string }>; llm: { calls: string; cost: string | null } }>('/v1/admin/usage'),
  });
  const { data: audit } = useQuery({
    queryKey: ['admin', 'audit'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; action: string; entity: string; at: string; who: string | null; about: string | null }> }>('/v1/audit'),
  });

  return (
    <div className="min-h-full">
      <PageHeader
        title="System"
        subtitle="Service status, failed jobs and the activity log."
      />

      <div className="page space-y-5">
        <div className="sheet grid divide-slate-200 max-sm:divide-y sm:grid-cols-3 sm:divide-x">
          <Service name="Database" state={health?.db} />
          <Service name="Work queue" state={health?.redis} />
          <Service name="Document reader" state={health?.sidecar} />
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard title="Use" subtitle={`${usage?.llm.calls ?? 0} AI calls, $${Number(usage?.llm.cost ?? 0).toFixed(2)}`}>
            <div className="divide-y divide-slate-100">
              {usage?.meters.map((m, idx) => (
                <div key={idx} className="flex justify-between py-2">
                  <span className="text-slate-600">{meterName(m.metric)}, {monthOf(m.period)}</span>
                  <span className="font-semibold tabular-nums">{Number(m.value).toLocaleString()}</span>
                </div>
              ))}
              {!usage?.meters.length && <p className="text-slate-600">Nothing used yet this month.</p>}
            </div>
          </SectionCard>

          {canRunAgain && (
            <SectionCard title={failed?.items.length ? `Failed jobs (${failed.items.length})` : 'Failed jobs'}>
              {!failed?.items.length ? (
                <p className="flex items-center gap-2">
                  <HexMark state="settled" label="Fine" /> No failed jobs.
                </p>
              ) : (
                <div className="space-y-1.5 text-xs text-red-700">
                  {failed.items.map((j) => (
                    <div key={`${j.queue}/${j.jobId}`} className="flex items-start justify-between gap-3 rounded-lg bg-red-50 px-3 py-2">
                      <span className="min-w-0 break-words">
                        {j.name}: {j.failedReason}
                      </span>
                      <button type="button" className="btn shrink-0" disabled={retry.isPending} onClick={() => retry.mutate(j)}>
                        Retry
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </SectionCard>
          )}
        </div>

        <SectionCard title="Recent activity">
          <div className="divide-y divide-slate-100">
            {audit?.items.slice(0, 20).map((e) => (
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
