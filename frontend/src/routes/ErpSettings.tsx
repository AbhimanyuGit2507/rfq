import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, StatusBadge, useToast } from '../components/ui';

type Entity = 'catalog' | 'customers' | 'price_rules';
const NAMES: Record<Entity, string> = { catalog: 'items', customers: 'customers', price_rules: 'prices' };

interface ChargeMapping {
  mapping: { freightItemId: string | null; miscItemId: string | null };
  candidates: Array<{ erpItemId: string; name: string }>;
}

/** Connects QuickBooks Desktop, the only ERP that works today. */
export function ErpSettingsSection() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [apiKey, setApiKey] = useState('');
  const [endUserId, setEndUserId] = useState('');
  const [busy, setBusy] = useState(false);
  const { data: health } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });
  const connected = Boolean(health?.provider && health.provider !== 'CSV');
  const { data: runs } = useQuery({
    queryKey: ['erp-sync-runs'],
    queryFn: () =>
      apiFetch<{
        items: Array<{ id: string; entity: Entity; status: string; started_at: string; counts?: { upserted?: number } }>;
        lastSuccess: Array<{ entity: Entity; last_success_at: string | null }>;
      }>('/v1/erp/sync-runs'),
    refetchInterval: 30_000,
  });
  const { data: charges } = useQuery({
    queryKey: ['erp-charges'],
    queryFn: () => apiFetch<ChargeMapping>('/v1/erp/charge-mapping'),
    enabled: connected && health?.ok === true,
  });

  const run = async (fn: () => Promise<string>, keys: string[]) => {
    setBusy(true);
    try {
      notify('success', await fn());
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Could not reach the server. Try again.');
    } finally {
      setBusy(false);
      for (const k of keys) void qc.invalidateQueries({ queryKey: [k] });
    }
  };

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await apiFetch('/v1/erp/connect/QBD_CONDUCTOR', {
        method: 'POST',
        body: JSON.stringify({ credentials: { conductorApiKey: apiKey.trim(), endUserId: endUserId.trim() } }),
      });
      setApiKey('');
      return 'QuickBooks Desktop is connected';
    }, ['erp-health', 'erp-charges', 'erp-sync-runs']);
  };

  const sync = (entity: Entity) =>
    void run(async () => {
      const res = await apiFetch<{ upserted: number }>('/v1/erp/sync', {
        method: 'POST',
        body: JSON.stringify({ entity, mode: 'delta' }),
      });
      return `${res.upserted} ${NAMES[entity]} updated`;
    }, ['erp-sync-runs']);

  const mapCharge = (key: 'freightItemId' | 'miscItemId', value: string) =>
    void run(async () => {
      await apiFetch('/v1/erp/charge-mapping', { method: 'POST', body: JSON.stringify({ ...charges!.mapping, [key]: value || null }) });
      return 'Saved';
    }, ['erp-charges']);

  return (
    <SectionCard
      title="QuickBooks Desktop"
      subtitle={connected ? health?.message : 'Not connected. Quotes and orders are saved as CSV files for you to import.'}
    >
      <form onSubmit={connect} className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div>
          <label className="label" htmlFor="conductor-key">
            Conductor secret key
          </label>
          <input
            id="conductor-key"
            type="password"
            autoComplete="off"
            required
            placeholder={connected ? 'Saved. Enter a new key to replace it.' : ''}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="field"
          />
        </div>
        <div>
          <label className="label" htmlFor="conductor-user">
            Conductor end-user ID
          </label>
          <input id="conductor-user" required value={endUserId} onChange={(e) => setEndUserId(e.target.value)} className="field" />
        </div>
        <button type="submit" disabled={busy} className="btn btn-primary">
          {connected ? 'Reconnect' : 'Connect'}
        </button>
      </form>
      <p className="mt-2 text-sm text-slate-600">
        Conductor links this app to the computer that holds your company file. That computer has to be on for live prices and for writing
        estimates.
      </p>

      {connected && (
        <div className="mt-5">
          <h3 className="text-sm font-semibold">Updated every hour</h3>
          <ul className="mt-1 divide-y divide-slate-200 text-sm">
            {(Object.keys(NAMES) as Entity[]).map((entity) => {
              const at = runs?.lastSuccess.find((l) => l.entity === entity)?.last_success_at;
              return (
                <li key={entity} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="w-24 capitalize">{NAMES[entity]}</span>
                  <span className="flex-1 text-slate-600">{at ? `Last updated ${new Date(at).toLocaleString()}` : 'Not read yet'}</span>
                  <button type="button" disabled={busy} onClick={() => sync(entity)} className="btn" aria-label={`Update ${NAMES[entity]} now`}>
                    Update now
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {charges && (
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          {(
            [
              ['freightItemId', 'Item to use for freight'],
              ['miscItemId', 'Item to use for lines that are not in the catalog'],
            ] as const
          ).map(([key, label]) => (
            <div key={key}>
              <label className="label" htmlFor={key}>
                {label}
              </label>
              <select
                id={key}
                disabled={busy}
                value={charges.mapping[key] ?? ''}
                onChange={(e) => mapCharge(key, e.target.value)}
                className="field"
              >
                <option value="">Not set: these quotes will not be written</option>
                {charges.candidates.map((c) => (
                  <option key={c.erpItemId} value={c.erpItemId}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      )}

      {Boolean(runs?.items.length) && (
        <ul className="mt-5 divide-y divide-slate-200 border-t border-slate-200 text-sm">
          {runs!.items.slice(0, 5).map((r) => (
            <li key={r.id} className="flex items-center justify-between py-2">
              <span>
                {r.counts?.upserted ?? 0} {NAMES[r.entity] ?? r.entity}, {new Date(r.started_at).toLocaleString()}
              </span>
              <StatusBadge value={r.status} />
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
