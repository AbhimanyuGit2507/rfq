import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Plus, Shield, CheckCircle2, Circle } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { DEFAULT_MARGIN_FLOOR } from '@cd/contracts';
import { ErpSettingsSection } from './ErpSettings';
import { PeopleSettings } from './PeopleSettings';
import { WorkspaceData } from './WorkspaceData';
import { CompanyDetails } from './CompanyDetails';
import { PageHeader, SectionCard, StatCard, StatusBadge, useToast } from '../components/ui';
import { activityName, meterName } from '../lib/words';

export function OnboardingPage() {
  const { data } = useQuery({
    queryKey: ['setup'],
    queryFn: () => apiFetch<{ steps: Array<{ id: string; label: string; to: string; done: boolean }> }>('/v1/settings/setup'),
  });
  const { data: mailboxes } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () => apiFetch<{ items: Array<{ intake_address: string }> }>('/v1/mailboxes'),
  });
  const steps = data?.steps ?? [];
  const done = steps.filter((s) => s.done).length;

  return (
    <div className="min-h-full">
      <PageHeader title="Setup" subtitle="Do these before you send real buyer emails here." />
      <div className="mx-auto max-w-3xl p-4 sm:p-6">
        <SectionCard title={steps.length ? `${done} of ${steps.length} done` : 'Steps'}>
          <progress className="mb-3 h-2 w-full" max={steps.length || 1} value={done} aria-label="Setup progress" />
          <ul className="divide-y divide-slate-100 text-sm">
            {steps.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-3 py-3">
                <span className="flex items-center gap-3">
                  {s.done ? (
                    <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" aria-label="Done" />
                  ) : (
                    <Circle className="h-5 w-5 shrink-0 text-slate-300" aria-label="Not done" />
                  )}
                  <span className={s.done ? 'text-slate-600' : 'font-medium'}>
                    {s.label}
                    {s.id === 'email' && mailboxes?.items[0] && (
                      <span className="block break-all text-xs text-slate-600">{mailboxes.items[0].intake_address}</span>
                    )}
                  </span>
                </span>
                <Link to={s.to} className={`shrink-0 text-sm font-semibold ${s.done ? 'text-slate-500' : 'text-blue-700'} hover:underline`}>
                  {s.done ? 'Change' : 'Do this'}
                </Link>
              </li>
            ))}
          </ul>
        </SectionCard>
      </div>
    </div>
  );
}

const asPercent = (share: string) => String(Number((Number(share) * 100).toFixed(2)));

export function SettingsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [mailboxEmail, setMailboxEmail] = useState('');
  const [verticalPack, setVerticalPack] = useState('fasteners');
  const [regionPack, setRegionPack] = useState<'us' | 'ca' | 'uk'>('us');
  const [validityDays, setValidityDays] = useState('30');
  const [marginFloorDraft, setMarginFloorDraft] = useState('');

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: () =>
      apiFetch<{ quote_validity_days: number; vertical_pack: string; region_pack?: 'us' | 'ca' | 'uk'; rep_view_all: boolean }>(
        '/v1/settings',
      ),
  });
  const { data: thresholds } = useQuery({
    queryKey: ['thresholds'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; key: string; scope: string; value: string }> }>('/v1/thresholds'),
  });
  const { data: mailboxes } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; display_address: string; intake_address: string; status: string }> }>('/v1/mailboxes'),
  });
  useEffect(() => {
    if (settings) {
      setVerticalPack(settings.vertical_pack);
      setRegionPack(settings.region_pack ?? 'us');
      setValidityDays(String(settings.quote_validity_days));
    }
  }, [settings]);

  useEffect(() => {
    const mf = thresholds?.items.find((t) => t.scope === 'tenant' && t.key === 'margin.floor') ??
      thresholds?.items.find((t) => t.key === 'margin_floor');
    if (thresholds) setMarginFloorDraft(asPercent(mf?.value ?? DEFAULT_MARGIN_FLOOR));
  }, [thresholds]);

  const saveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          verticalPack,
          regionPack,
          quoteValidityDays: Number(validityDays) || 30,
        }),
      });
      notify('success', 'Settings saved');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The settings were not saved. Try again.');
    }
  };

  const saveThreshold = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/thresholds', {
        method: 'PATCH',
        body: JSON.stringify({
          items: [{ key: 'margin.floor', scope: 'tenant', scopeRef: '', value: String(Number((Number(marginFloorDraft) / 100).toFixed(4))) }],
        }),
      });
      notify('success', 'Lowest margin saved');
      void qc.invalidateQueries({ queryKey: ['thresholds'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The margin was not saved. Try again.');
    }
  };

  const addMailbox = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/mailboxes', { method: 'POST', body: JSON.stringify({ displayAddress: mailboxEmail }) });
      setMailboxEmail('');
      notify('success', 'Address created');
      void qc.invalidateQueries({ queryKey: ['mailboxes'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The address was not created. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Settings" />

      <div className="mx-auto max-w-5xl space-y-5 p-6 text-xs">
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard title="What you sell">
            <form onSubmit={saveSettings} className="space-y-3">
              <div>
                <label htmlFor="vertical" className="block font-medium text-slate-700">Products</label>
                <select id="vertical" value={verticalPack} onChange={(e) => setVerticalPack(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5">
                  <option value="fasteners">Fasteners, inch and metric</option>
                  <option value="pvf">Pipe, valves and fittings</option>
                  <option value="electrical">Electrical and wire</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="region" className="block font-medium text-slate-700">Country</label>
                  <select id="region" value={regionPack} onChange={(e) => setRegionPack(e.target.value as 'us' | 'ca' | 'uk')} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5">
                    <option value="us">United States (USD)</option>
                    <option value="ca">Canada (CAD)</option>
                    <option value="uk">United Kingdom (GBP)</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="validity" className="block font-medium text-slate-700">Quotes are valid for (days)</label>
                  <input id="validity" value={validityDays} onChange={(e) => setValidityDays(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono" />
                </div>
              </div>
              <button type="submit" className="rounded-lg bg-blue-600 px-4 py-1.5 font-semibold text-white hover:bg-blue-700">
                Save
              </button>
            </form>
          </SectionCard>

          <SectionCard title="Lowest margin" subtitle="A quote below this goes to a manager.">
            <form onSubmit={saveThreshold} className="mb-3 flex items-end gap-2">
              <div className="flex-1">
                <label className="block font-medium text-slate-700">Percent of the selling price</label>
                <input type="number" min="0" max="99" step="0.1" required aria-label="Lowest margin in percent" value={marginFloorDraft} onChange={(e) => setMarginFloorDraft(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono" />
              </div>
              <button type="submit" className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
                Save margin
              </button>
            </form>
          </SectionCard>
        </div>

        <CompanyDetails />

        <ErpSettingsSection />

        <SectionCard title="Email addresses" subtitle="Have your mail server redirect buyer emails to the address shown and they become requests. Use a redirect, not a forward: a forward hides who the buyer is.">
          <form onSubmit={addMailbox} className="mb-3 flex gap-2">
            <input
              type="email"
              required
              placeholder="quotes@yourdistributor.com"
              value={mailboxEmail}
              onChange={(e) => setMailboxEmail(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5"
            />
            <button type="submit" className="flex items-center gap-1 rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
              <Plus className="h-3.5 w-3.5" /> Create address
            </button>
          </form>
          <div className="divide-y divide-slate-100">
            {mailboxes?.items.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  <strong>{m.display_address}</strong> goes to <code className="font-mono text-blue-700">{m.intake_address}</code>
                </span>
                <StatusBadge value={m.status} />
              </div>
            ))}
          </div>
        </SectionCard>

        <PeopleSettings />
        <WorkspaceData />
      </div>
    </div>
  );
}

const running = (state: string | undefined) => (state === undefined ? '…' : state === 'ok' ? 'Running' : 'Not running');

export function AdminPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { data: health } = useQuery({
    queryKey: ['admin', 'health'],
    queryFn: () => apiFetch<{ db: string; redis: string; sidecar: string }>('/v1/admin/health'),
  });
  const { data: failed } = useQuery({
    queryKey: ['admin', 'failed-jobs'],
    queryFn: () => apiFetch<{ items: Array<{ queue: string; jobId: string; name: string; failedReason: string }> }>('/v1/admin/failed-jobs'),
  });
  const retry = useMutation({
    mutationFn: (j: { queue: string; jobId: string }) =>
      apiFetch(`/v1/admin/failed-jobs/${j.queue}/${encodeURIComponent(j.jobId)}/retry`, { method: 'POST' }),
    onSuccess: () => notify('success', 'Running it again'),
    onError: (err) => notify('error', err instanceof ApiError ? err.message : 'Could not reach the server'),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['admin', 'failed-jobs'] }),
  });
  const { data: usage } = useQuery({
    queryKey: ['admin', 'usage'],
    queryFn: () => apiFetch<{ meters: Array<{ period: string; metric: string; value: string }>; llm: { calls: string; cost: string | null } }>('/v1/admin/usage'),
  });
  const { data: audit } = useQuery({
    queryKey: ['admin', 'audit'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; action: string; entity: string; at: string }> }>('/v1/audit'),
  });

  return (
    <div className="min-h-full">
      <PageHeader
        title="System"
        subtitle="Whether everything is running, what failed, and who did what."
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard label="Database" value={running(health?.db)} tone={health?.db === 'ok' ? 'success' : 'default'} />
          <StatCard label="Work queue" value={running(health?.redis)} tone={health?.redis === 'ok' ? 'success' : 'default'} />
          <StatCard label="Document reader" value={running(health?.sidecar)} tone={health?.sidecar === 'ok' ? 'success' : 'default'} />
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard title="Use this month" subtitle={`${usage?.llm.calls ?? 0} AI calls, $${Number(usage?.llm.cost ?? 0).toFixed(2)}`}>
            <div className="divide-y divide-slate-100">
              {usage?.meters.map((m, idx) => (
                <div key={idx} className="flex justify-between py-2">
                  <span className="text-slate-600">{meterName(m.metric)}, {m.period}</span>
                  <span className="font-mono font-semibold text-slate-900">{m.value}</span>
                </div>
              ))}
              {!usage?.meters.length && <div className="text-slate-400">No metered usage yet this period.</div>}
            </div>
          </SectionCard>

          <SectionCard title={`Failed work (${failed?.items.length ?? 0})`}>
            {!failed?.items.length ? (
              <div className="flex items-center gap-2 text-emerald-700 font-medium">
                <Shield className="h-4 w-4" /> Nothing has failed.
              </div>
            ) : (
              <div className="space-y-1.5 font-mono text-xs text-red-700">
                {failed.items.map((j) => (
                  <div key={`${j.queue}/${j.jobId}`} className="flex items-start justify-between gap-3 rounded bg-red-50 p-2">
                    <span className="min-w-0 break-words">
                      {j.name}: {j.failedReason}
                    </span>
                    <button type="button" className="btn shrink-0 font-sans" disabled={retry.isPending} onClick={() => retry.mutate(j)}>
                      Run again
                    </button>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>

        <SectionCard title="Recent activity">
          <div className="divide-y divide-slate-100">
            {audit?.items.slice(0, 20).map((e) => (
              <div key={e.id} className="flex items-center justify-between py-2">
                <span className="font-medium text-slate-800">
                  {activityName(e.action)}
                </span>
                <span className="font-mono text-xs text-slate-400">{new Date(e.at).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
