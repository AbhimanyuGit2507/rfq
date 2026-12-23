import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, Download, Plus, RefreshCw, Shield } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { PageHeader, SectionCard, StatCard, StatusBadge, useToast } from '../components/ui';

export function OnboardingPage() {
  const { data: mailboxes } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; display_address: string; intake_address: string; status: string }> }>('/v1/mailboxes'),
  });

  const steps = [
    { label: 'Configure vertical pack, region pack & quote defaults', to: '/settings' },
    { label: 'Import Catalog CSV or connect your ERP connector', to: '/catalog' },
    { label: 'Verify customer accounts & contract price rules', to: '/price-rules' },
    { label: 'Review learned buyer aliases & thresholds', to: '/aliases' },
    { label: `Issue intake redirect address (${mailboxes?.items[0]?.intake_address ?? 'configure in Settings'})`, to: '/settings' },
    { label: 'Set confidence & margin-floor guardrails', to: '/settings' },
    { label: 'Invite sales reps & approval managers', to: '/settings' },
    { label: 'Upload or redirect a sample RFQ & test workbench', to: '/inbox' },
  ];

  return (
    <div className="min-h-full">
      <PageHeader title="Pilot Onboarding Checklist" subtitle="Complete these milestones before routing live buyer traffic" />
      <div className="mx-auto max-w-3xl p-6">
        <SectionCard title="Launch Readiness">
          <div className="divide-y divide-slate-100 text-xs">
            {steps.map((s, i) => (
              <div key={i} className="flex items-center justify-between gap-3 py-3">
                <div className="flex items-center gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-50 font-mono text-[11px] font-bold text-blue-700 ring-1 ring-inset ring-blue-200">
                    {i + 1}
                  </span>
                  <span className="font-medium text-slate-800">{s.label}</span>
                </div>
                <Link to={s.to} className="shrink-0 font-semibold text-blue-600 hover:underline">
                  Configure →
                </Link>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

export function SettingsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [mailboxEmail, setMailboxEmail] = useState('');
  const [verticalPack, setVerticalPack] = useState('fasteners');
  const [regionPack, setRegionPack] = useState<'us' | 'ca' | 'uk'>('us');
  const [validityDays, setValidityDays] = useState('30');
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserRole, setNewUserRole] = useState<'rep' | 'manager' | 'admin' | 'readonly'>('rep');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [marginFloorDraft, setMarginFloorDraft] = useState('0.15');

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
  const { data: users } = useQuery({
    queryKey: ['users'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; name: string; email: string; role: string; status: string }> }>('/v1/users'),
  });

  useEffect(() => {
    if (settings) {
      setVerticalPack(settings.vertical_pack);
      setRegionPack(settings.region_pack ?? 'us');
      setValidityDays(String(settings.quote_validity_days));
    }
  }, [settings]);

  useEffect(() => {
    const mf = thresholds?.items.find((t) => t.key === 'margin_floor');
    if (mf) setMarginFloorDraft(mf.value);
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
      notify('success', 'Workspace settings saved');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Failed to save settings');
    }
  };

  const saveThreshold = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/thresholds', {
        method: 'PATCH',
        body: JSON.stringify({
          items: [{ key: 'margin_floor', scope: 'tenant', scopeRef: '', value: marginFloorDraft }],
        }),
      });
      notify('success', 'Margin floor threshold updated');
      void qc.invalidateQueries({ queryKey: ['thresholds'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Failed to update threshold');
    }
  };

  const addMailbox = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/mailboxes', { method: 'POST', body: JSON.stringify({ displayAddress: mailboxEmail }) });
      setMailboxEmail('');
      notify('success', 'Intake mailbox issued');
      void qc.invalidateQueries({ queryKey: ['mailboxes'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Failed to issue mailbox');
    }
  };

  const addUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/users', {
        method: 'POST',
        body: JSON.stringify({
          name: newUserName,
          email: newUserEmail,
          role: newUserRole,
          ...(newUserPassword ? { password: newUserPassword } : {}),
        }),
      });
      setNewUserName('');
      setNewUserEmail('');
      setNewUserPassword('');
      notify('success', 'Team member invited');
      void qc.invalidateQueries({ queryKey: ['users'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Failed to add user');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Workspace Settings, Users & ERP" subtitle="Configure industry packs, approval guardrails, team access, intake routing, and ERP sync" />

      <div className="mx-auto max-w-5xl space-y-5 p-6 text-xs">
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard title="Industry & Regional Pack">
            <form onSubmit={saveSettings} className="space-y-3">
              <div>
                <label className="block font-medium text-slate-700">Vertical Pack</label>
                <select value={verticalPack} onChange={(e) => setVerticalPack(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5">
                  <option value="fasteners">Fasteners (Inch &amp; Metric Threads)</option>
                  <option value="pvf">Pipe, Valves &amp; Fittings (PVF)</option>
                  <option value="electrical">Electrical &amp; Wire</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700">Region Pack</label>
                  <select value={regionPack} onChange={(e) => setRegionPack(e.target.value as 'us' | 'ca' | 'uk')} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5">
                    <option value="us">United States (USD)</option>
                    <option value="ca">Canada (CAD)</option>
                    <option value="uk">United Kingdom (GBP)</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700">Quote Validity (days)</label>
                  <input value={validityDays} onChange={(e) => setValidityDays(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono" />
                </div>
              </div>
              <button type="submit" className="rounded-lg bg-blue-600 px-4 py-1.5 font-semibold text-white hover:bg-blue-700">
                Save Pack Settings
              </button>
            </form>
          </SectionCard>

          <SectionCard title="Policy Thresholds" subtitle="Hard commercial guardrails enforced during quoting">
            <form onSubmit={saveThreshold} className="mb-3 flex items-end gap-2">
              <div className="flex-1">
                <label className="block font-medium text-slate-700">Tenant Margin Floor (decimal, e.g. 0.15 = 15%)</label>
                <input value={marginFloorDraft} onChange={(e) => setMarginFloorDraft(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono" />
              </div>
              <button type="submit" className="rounded-lg bg-slate-900 px-3.5 py-1.5 font-semibold text-white hover:bg-slate-800">
                Update Floor
              </button>
            </form>
            <div className="divide-y divide-slate-100">
              {thresholds?.items.map((t) => (
                <div key={t.id} className="flex justify-between py-1.5">
                  <span className="font-mono text-slate-600">{t.key} ({t.scope})</span>
                  <span className="font-mono font-semibold text-slate-900">{t.value}</span>
                </div>
              ))}
            </div>
          </SectionCard>
        </div>

        <ErpSettingsSection />

        <SectionCard title="Intake Mailboxes (Redirect Addresses)" subtitle="Forward or redirect buyer quote emails to any generated address below">
          <form onSubmit={addMailbox} className="mb-3 flex gap-2">
            <input
              type="email"
              required
              placeholder="quotes@yourdistributor.com"
              value={mailboxEmail}
              onChange={(e) => setMailboxEmail(e.target.value)}
              className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5"
            />
            <button type="submit" className="flex items-center gap-1 rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
              <Plus className="h-3.5 w-3.5" /> Issue Redirect Address
            </button>
          </form>
          <div className="divide-y divide-slate-100">
            {mailboxes?.items.map((m) => (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span>
                  <strong>{m.display_address}</strong> → <code className="font-mono text-blue-700">{m.intake_address}</code>
                </span>
                <StatusBadge value={m.status} />
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard title={`Team Access (${users?.items.length ?? 0})`}>
          <form onSubmit={addUser} className="mb-3 flex flex-wrap gap-2">
            <input required placeholder="Full name" value={newUserName} onChange={(e) => setNewUserName(e.target.value)} className="w-40 rounded-lg border border-slate-300 px-2.5 py-1.5" />
            <input required type="email" placeholder="user@company.com" value={newUserEmail} onChange={(e) => setNewUserEmail(e.target.value)} className="min-w-[180px] flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5" />
            <select value={newUserRole} onChange={(e) => setNewUserRole(e.target.value as 'rep' | 'manager' | 'admin' | 'readonly')} className="rounded-lg border border-slate-300 px-2.5 py-1.5">
              <option value="rep">Sales Rep</option>
              <option value="manager">Manager</option>
              <option value="admin">Admin</option>
              <option value="readonly">Read-only</option>
            </select>
            <input type="password" placeholder="Optional password (10+ chars)" value={newUserPassword} onChange={(e) => setNewUserPassword(e.target.value)} className="w-48 rounded-lg border border-slate-300 px-2.5 py-1.5" />
            <button type="submit" className="rounded-lg bg-slate-900 px-3.5 py-1.5 font-semibold text-white hover:bg-slate-800">Add User</button>
          </form>
          <div className="divide-y divide-slate-100">
            {users?.items.map((u) => (
              <div key={u.id} className="flex items-center justify-between py-2">
                <div>
                  <span className="font-medium text-slate-900">{u.name}</span>{' '}
                  <span className="text-slate-500">({u.email})</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[11px] uppercase text-slate-700">{u.role}</span>
                  <StatusBadge value={u.status} />
                </div>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

function ErpSettingsSection() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [provider, setProvider] = useState('QBD_CONDUCTOR');
  const { data: health } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });
  const { data: syncRuns } = useQuery({
    queryKey: ['erp-sync-runs'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; entity: string; mode: string; status: string; started_at: string; counts?: { upserted?: number } }> }>(
        '/v1/erp/sync-runs',
      ),
  });

  const connect = async () => {
    try {
      await apiFetch(`/v1/erp/connect/${provider}`, { method: 'POST', body: JSON.stringify({ credentials: {} }) });
      notify('success', `Connected ${provider}`);
      void qc.invalidateQueries({ queryKey: ['erp-health'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Connection failed');
    }
  };

  const syncNow = async (entity: 'catalog' | 'customers') => {
    try {
      const res = await apiFetch<{ upserted: number }>('/v1/erp/sync', {
        method: 'POST',
        body: JSON.stringify({ entity, mode: 'delta' }),
      });
      notify('success', `Synced ${entity}: ${res.upserted} records`);
      void qc.invalidateQueries({ queryKey: ['erp-sync-runs'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : `Failed to sync ${entity}`);
    }
  };

  return (
    <SectionCard title="ERP Connector & Sync Engine" subtitle={`Current: ${health?.provider ?? 'CSV Standalone'} — ${health?.message ?? 'Ready'}`}>
      <div className="flex flex-wrap gap-2">
        <select value={provider} onChange={(e) => setProvider(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5">
          <option value="QBD_CONDUCTOR">QuickBooks Desktop (Conductor)</option>
          <option value="INTUIT">QuickBooks Online (Intuit)</option>
          <option value="NETSUITE">NetSuite</option>
          <option value="ODOO">Odoo</option>
          <option value="ACUMATICA">Acumatica</option>
          <option value="BC_ONLINE">Business Central Online</option>
        </select>
        <button type="button" onClick={() => void connect()} className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
          Connect ERP
        </button>
        <button type="button" onClick={() => void syncNow('catalog')} className="flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50">
          <RefreshCw className="h-3 w-3" /> Sync Catalog
        </button>
        <button type="button" onClick={() => void syncNow('customers')} className="flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50">
          <RefreshCw className="h-3 w-3" /> Sync Customers
        </button>
      </div>
      {Boolean(syncRuns?.items.length) && (
        <div className="mt-3 divide-y divide-slate-100 border-t border-slate-100 pt-2">
          {syncRuns?.items.slice(0, 5).map((r) => (
            <div key={r.id} className="flex items-center justify-between py-1.5 text-[11px]">
              <span className="font-mono text-slate-700">
                {r.entity} ({r.mode}) · {r.counts?.upserted ?? 0} records
              </span>
              <StatusBadge value={r.status} />
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
}

export function AdminPage() {
  const { notify } = useToast();
  const [exportUrl, setExportUrl] = useState<string | null>(null);
  const { data: health } = useQuery({
    queryKey: ['admin', 'health'],
    queryFn: () => apiFetch<{ db: string; redis: string; sidecar: string }>('/v1/admin/health'),
  });
  const { data: failed } = useQuery({
    queryKey: ['admin', 'failed-jobs'],
    queryFn: () => apiFetch<{ items: Array<{ queue: string; jobId: string; name: string; failedReason: string }> }>('/v1/admin/failed-jobs'),
  });
  const { data: usage } = useQuery({
    queryKey: ['admin', 'usage'],
    queryFn: () => apiFetch<{ meters: Array<{ period: string; metric: string; value: string }>; llm: { calls: string; cost: string | null } }>('/v1/admin/usage'),
  });
  const { data: audit } = useQuery({
    queryKey: ['admin', 'audit'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; action: string; entity: string; at: string }> }>('/v1/audit'),
  });

  const runExport = async () => {
    try {
      const res = await apiFetch<{ downloadUrl: string }>('/v1/exports', { method: 'POST' });
      setExportUrl(res.downloadUrl);
      notify('success', 'Full tenant archive ready for download');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Export failed');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="System Admin & Audit Console"
        subtitle="Service health, dead-letter job monitoring, usage metering, immutable audit trail, and data portability"
        actions={
          <button
            type="button"
            onClick={() => void runExport()}
            className="flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" /> Export Full Tenant ZIP
          </button>
        }
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6 text-xs">
        {exportUrl && (
          <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-emerald-900">
            <span className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> Export archive ready (24h signed link):
            </span>
            <a href={exportUrl} className="font-semibold underline">
              Download ZIP
            </a>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard label="PostgreSQL + RLS" value={health?.db ?? '…'} tone={health?.db === 'ok' ? 'success' : 'default'} />
          <StatCard label="Redis + BullMQ" value={health?.redis ?? '…'} tone={health?.redis === 'ok' ? 'success' : 'default'} />
          <StatCard label="Python Document Sidecar" value={health?.sidecar ?? '…'} tone={health?.sidecar === 'ok' ? 'success' : 'default'} />
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <SectionCard title="Usage Metering & AI Spend" subtitle={`Total LLM calls: ${usage?.llm.calls ?? 0} · Cost: $${usage?.llm.cost ?? '0'}`}>
            <div className="divide-y divide-slate-100">
              {usage?.meters.map((m, idx) => (
                <div key={idx} className="flex justify-between py-2">
                  <span className="text-slate-600">{m.period} · {m.metric}</span>
                  <span className="font-mono font-semibold text-slate-900">{m.value}</span>
                </div>
              ))}
              {!usage?.meters.length && <div className="text-slate-400">No metered usage yet this period.</div>}
            </div>
          </SectionCard>

          <SectionCard title={`Failed Queue Jobs (${failed?.items.length ?? 0})`}>
            {!failed?.items.length ? (
              <div className="flex items-center gap-2 text-emerald-700 font-medium">
                <Shield className="h-4 w-4" /> Zero dead-letter jobs.
              </div>
            ) : (
              <div className="space-y-1.5 font-mono text-[11px] text-red-700">
                {failed.items.map((j, i) => (
                  <div key={i} className="rounded bg-red-50 p-2">
                    {j.queue}/{j.name}: {j.failedReason}
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>

        <SectionCard title="Recent Immutable Audit Events">
          <div className="divide-y divide-slate-100">
            {audit?.items.slice(0, 20).map((e) => (
              <div key={e.id} className="flex items-center justify-between py-2">
                <span className="font-medium text-slate-800">
                  <code className="font-mono text-blue-700">{e.action}</code> · {e.entity}
                </span>
                <span className="font-mono text-[11px] text-slate-400">{new Date(e.at).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
