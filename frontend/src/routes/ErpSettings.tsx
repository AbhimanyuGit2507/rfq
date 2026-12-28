import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDateTime } from '../lib/format';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { SectionCard, StatusBadge, useToast } from '../components/ui';
import { ConnectionCheck } from './ConnectionCheck';

type Entity = 'catalog' | 'customers' | 'price_rules';
const NAMES: Record<Entity, string> = { catalog: 'items', customers: 'customers', price_rules: 'prices' };
/** Read by itself for the exception reports, so there is nothing to press. */
const nameOf = (entity: string) => (entity === 'documents' ? 'invoices, bills and orders' : (NAMES[entity as Entity] ?? entity));

interface ChargeMapping {
  mapping: { freightItemId: string | null; miscItemId: string | null };
  candidates: Array<{ erpItemId: string; name: string }>;
}

type Provider = 'QBD_CONDUCTOR' | 'ODOO';
/** The ERPs that work today, and what each asks for. */
const ERPS: Record<Provider, { name: string; note: string; fields: Array<{ key: string; label: string; secret?: boolean; hint?: string }> }> = {
  QBD_CONDUCTOR: {
    name: 'QuickBooks Desktop',
    note: 'Conductor links this app to the computer that holds your company file. That computer has to be on for live prices and for writing estimates.',
    fields: [
      { key: 'conductorApiKey', label: 'Conductor secret key', secret: true },
      { key: 'endUserId', label: 'Conductor end-user ID' },
    ],
  },
  ODOO: {
    name: 'Odoo',
    note: 'Versions 17 to 19. Make an Odoo user for this app with the Sales role, and an API key under that user’s Preferences, Account Security. Quotes are written as quotations and orders as confirmed sales orders. For exception reports the user also has to see purchase orders, bills and invoices.',
    fields: [
      { key: 'url', label: 'Odoo address', hint: 'https://yourcompany.odoo.com' },
      { key: 'database', label: 'Database', hint: 'yourcompany' },
      { key: 'login', label: 'User’s login' },
      { key: 'apiKey', label: 'API key', secret: true },
    ],
  },
};

/** Connects the ERP, brings its items, customers and prices over, and says how that is going. */
export function ErpSettingsSection() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [picked, setPicked] = useState<Provider | null>(null);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const { data: health } = useQuery({
    queryKey: ['erp-health'],
    queryFn: () => apiFetch<{ provider?: string; ok: boolean; message: string }>('/v1/erp/health'),
  });
  const connected = Boolean(health?.provider && health.provider !== 'CSV');
  const current = connected && health!.provider! in ERPS ? (health!.provider as Provider) : null;
  const provider = picked ?? current ?? 'QBD_CONDUCTOR';
  const erp = ERPS[provider];
  const { data: runs } = useQuery({
    queryKey: ['erp-sync-runs'],
    queryFn: () =>
      apiFetch<{
        items: Array<{ id: string; entity: string; status: string; started_at: string; reason: string | null; counts?: { upserted?: number } }>;
        lastSuccess: Array<{ entity: string; last_success_at: string | null }>;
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
      await apiFetch(`/v1/erp/connect/${provider}`, {
        method: 'POST',
        body: JSON.stringify({ credentials: Object.fromEntries(erp.fields.map((f) => [f.key, (credentials[f.key] ?? '').trim()])) }),
      });
      setCredentials({});
      setPicked(null);
      return `${erp.name} is connected`;
    }, ['erp-health', 'erp-charges', 'erp-sync-runs', 'erp-check']);
  };

  const disconnect = () => {
    setLeaving(false);
    void run(async () => {
      await apiFetch('/v1/erp/connection', { method: 'DELETE' });
      return `${ERPS[current!].name} is disconnected`;
    }, ['erp-health', 'erp-charges', 'erp-sync-runs', 'erp-check']);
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
      title="Your ERP"
      subtitle={connected ? health?.message : 'Not connected. Quotes and orders are saved as CSV files for you to import.'}
    >
      <form onSubmit={connect} className="space-y-4">
        <div className="sm:max-w-xs">
          <label className="label" htmlFor="erp-provider">
            ERP
          </label>
          <select
            id="erp-provider"
            className="field"
            value={provider}
            onChange={(e) => {
              setPicked(e.target.value as Provider);
              setCredentials({});
            }}
          >
            {Object.entries(ERPS).map(([id, e]) => (
              <option key={id} value={id}>
                {e.name}
              </option>
            ))}
          </select>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {erp.fields.map((f) => (
            <div key={f.key}>
              <label className="label" htmlFor={`erp-${f.key}`}>
                {f.label}
              </label>
              <input
                id={`erp-${f.key}`}
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                required
                placeholder={f.secret && provider === current ? 'Saved. Enter it again to change the connection.' : f.hint}
                value={credentials[f.key] ?? ''}
                onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })}
                className="field"
              />
            </div>
          ))}
        </div>
        <p className="text-sm text-slate-600">{erp.note}</p>
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy} className="btn btn-primary">
            {provider === current ? 'Reconnect' : `Connect ${erp.name}`}
          </button>
          {current && provider === current && (
            <button type="button" disabled={busy} onClick={() => setLeaving(true)} className="btn">
              Disconnect
            </button>
          )}
        </div>
        {current && provider !== current && (
          <p className="text-sm text-slate-600">This replaces {ERPS[current].name}. One ERP is used at a time.</p>
        )}
      </form>

      {current && (
        <Modal open={leaving} onClose={() => setLeaving(false)} title={`Disconnect ${ERPS[current].name}?`} subtitle="Nothing is read from it or written to it any more, and the saved key is deleted. Items, customers and prices stay as they are now. Quotes and orders are saved as CSV files until an ERP is connected again.">
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setLeaving(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={disconnect}>
              Disconnect
            </button>
          </div>
        </Modal>
      )}

      {connected && (
        <div className="mt-5">
          <h3 className="text-sm font-semibold">Changes are read every hour</h3>
          <p className="text-sm text-slate-600">While a quote is drafted, prices and stock are asked for live. What was deleted in {current ? ERPS[current].name : 'the ERP'} is found once a week.</p>
          <ul className="mt-1 divide-y divide-slate-200 text-sm">
            {(Object.keys(NAMES) as Entity[]).filter((e) => e !== 'price_rules' || current !== 'ODOO').map((entity) => {
              const at = runs?.lastSuccess.find((l) => l.entity === entity)?.last_success_at;
              return (
                <li key={entity} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="w-24 capitalize">{NAMES[entity]}</span>
                  <span className="flex-1 text-slate-600">{at ? `Last updated ${formatDateTime(at)}` : 'Not read yet'}</span>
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

      {connected && <ConnectionCheck />}

      {Boolean(runs?.items.length) && (
        <ul className="mt-5 divide-y divide-slate-200 border-t border-slate-200 text-sm">
          {runs!.items.slice(0, 5).map((r) => (
            <li key={r.id} className="flex items-center justify-between py-2">
              <span className="min-w-0 pr-3">
                {r.status === 'failed' ? <span className="inline-block first-letter:uppercase">{nameOf(r.entity)}</span> : `${r.counts?.upserted ?? 0} ${nameOf(r.entity)}`}, {formatDateTime(r.started_at)}
                {r.reason && <span className="block text-slate-600">{r.reason}</span>}
              </span>
              <StatusBadge value={r.status} />
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
