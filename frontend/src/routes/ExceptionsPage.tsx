import React, { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { MONEY_GROUPS, MONEY_WORDS, type MoneyColumn, type MoneyKind, type MoneyProof } from '@cd/contracts';
import { ChevronDown, CircleCheck, Download, FileWarning } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, Loading, PageHeader, Tabs, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney, formatQty, formatUnitPrice } from '../lib/format';

type Status = 'open' | 'done' | 'dismissed';
interface Sum {
  count: number;
  amount: string;
}
interface Overview {
  coverage: {
    on: boolean;
    provider: string | null;
    readAt: string | null;
    kinds: Array<{ kind: string; count: number; readBackTo: string | null; isComplete: boolean; unavailable: string | null }>;
  };
  checks: Array<{ kind: MoneyKind; whyNot: string | null } & Record<Status, Sum>>;
}
interface Finding {
  id: string;
  kind: MoneyKind;
  status: Status;
  amount: string;
  proof: MoneyProof;
  note: string | null;
  settledBy: string | null;
  settledAt: string | null;
}

const AT_ONCE = 20;
const NAMES: Record<string, string> = {
  INVOICE: 'Invoices', CREDIT_MEMO: 'Credit memos', BILL: 'Supplier bills', VENDOR_CREDIT: 'Supplier credits', PURCHASE_ORDER: 'Purchase orders', SALES_ORDER: 'Sales orders',
};

const tab = (name: string, n: number) => (n > 0 ? `${name} (${n.toLocaleString('en-US')})` : name);

function cell(value: string | number | null, as: MoneyColumn['as']): string {
  if (value === null || value === '') return '';
  if (as === 'money') return formatMoney(value);
  if (as === 'price') return formatUnitPrice(String(value));
  if (as === 'number') return formatQty(value);
  return as === 'day' ? formatDate(String(value)) : String(value);
}

function Proof({ proof }: { proof: MoneyProof }) {
  if (proof.rows.length === 0) return null;
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm" aria-label={`Records behind ${proof.title}`}>
        <thead>
          <tr className="border-b border-slate-200 text-slate-600">
            {proof.columns.map((c) => (
              <th key={c.name} scope="col" className={`whitespace-nowrap py-1.5 pr-4 font-medium ${c.as === 'text' || c.as === 'day' ? 'text-left' : 'text-right'}`}>
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {proof.rows.map((row, i) => (
            <tr key={i} className="border-b border-slate-100 last:border-0">
              {row.map((v, k) => {
                const as = proof.columns[k]?.as ?? 'text';
                return (
                  <td key={k} className={`py-1.5 pr-4 ${as === 'text' ? '' : 'whitespace-nowrap'} ${as === 'text' || as === 'day' ? '' : 'text-right tabular-nums'}`}>
                    {cell(v, as)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FindingRow({ finding, settle, busy }: { finding: Finding; busy: boolean; settle: (id: string, status: Status, note?: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const { proof } = finding;
  return (
    <li className="px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="link text-left font-semibold">
          {proof.title}
        </button>
        <span className="font-semibold tabular-nums">{formatMoney(finding.amount)}</span>
      </div>
      <p className="text-slate-600">{proof.detail}</p>
      {finding.status !== 'open' && (
        <p className="mt-1 text-sm text-slate-600">
          {finding.status === 'done' ? 'Resolved' : 'Dismissed'} by {finding.settledBy ?? 'a former user'}
          {finding.settledAt ? ` on ${formatDate(finding.settledAt)}` : ''}
          {finding.note ? `: ${finding.note}` : ''}
        </p>
      )}
      {open && (
        <>
          <Proof proof={proof} />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {finding.status === 'open' ? (
              <>
                <input aria-label={`Note on ${proof.title}`} placeholder="Note (optional)" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} className="field max-w-sm flex-1 py-1.5" />
                <button type="button" disabled={busy} onClick={() => void settle(finding.id, 'done', note)} className="btn btn-primary">
                  Mark resolved
                </button>
                <button type="button" disabled={busy} onClick={() => void settle(finding.id, 'dismissed', note)} className="btn">
                  Dismiss
                </button>
              </>
            ) : (
              <button type="button" disabled={busy} onClick={() => void settle(finding.id, 'open')} className="btn">
                Reopen
              </button>
            )}
          </div>
        </>
      )}
    </li>
  );
}

function Check({ kind, status }: { kind: MoneyKind; status: Status }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [shown, setShown] = useState(AT_ONCE);
  const [busy, setBusy] = useState(false);
  const { data } = useQuery({
    queryKey: ['money', 'findings', kind, status, shown],
    queryFn: () => apiFetch<{ items: Finding[]; total: number }>(`/v1/money/findings?kind=${kind}&status=${status}&limit=${shown}`),
    placeholderData: keepPreviousData,
  });
  const settle = async (id: string, to: Status, note?: string) => {
    setBusy(true);
    try {
      await apiFetch(`/v1/money/findings/${id}`, { method: 'POST', body: JSON.stringify({ status: to, note: note?.trim() || null }) });
      notify('success', to === 'open' ? 'Exception reopened' : to === 'done' ? 'Marked as resolved' : 'Exception dismissed');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'This was not saved. Try again.');
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['money'] });
    }
  };
  const words = MONEY_WORDS[kind];
  return (
    <div className="border-t border-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 bg-slate-50 px-4 py-3 text-sm text-slate-600 sm:px-5">
        <div className="max-w-prose">
          <p>{words.how}</p>
          {status === 'open' && <p className="mt-1">{words.next}</p>}
        </div>
        <a href={`/v1/money/findings.csv?kind=${kind}&status=${status}`} className="btn">
          <Download className="h-3.5 w-3.5" /> Download CSV
        </a>
      </div>
      {!data ? (
        <div className="px-5 pb-4">
          <Loading what="the list" />
        </div>
      ) : (
        <ul className="divide-y divide-slate-200 border-t border-slate-200">
          {data.items.map((f) => (
            <FindingRow key={f.id} finding={f} busy={busy} settle={settle} />
          ))}
        </ul>
      )}
      {data && data.total > data.items.length && (
        <div className="border-t border-slate-200 px-4 py-3 sm:px-5">
          <button type="button" className="btn" disabled={shown >= 200} onClick={() => setShown(Math.min(200, shown + 60))}>
            Show more
          </button>
          <span className="ml-3 text-sm text-slate-600">
            The {data.items.length} largest of {data.total.toLocaleString('en-US')}
          </span>
        </div>
      )}
    </div>
  );
}

function TurnOn({ provider, busy, turn }: { provider: string | null; busy: boolean; turn: (on: boolean) => void }) {
  const { can } = useAuth();
  const isAdmin = can('admin:connectors');
  if (!provider) {
    return (
      <EmptyState
        icon={FileWarning}
        title="Connect your ERP to use exception reports"
        description="They compare the invoices, bills and orders in QuickBooks Desktop or Odoo. Imported files do not hold those."
        action={isAdmin ? <Link to="/settings" className="btn btn-primary">Connect your ERP</Link> : undefined}
      />
    );
  }
  return (
    <section className="sheet max-w-3xl px-5 py-5">
      <h2 className="text-base font-semibold">Turn on exception reports</h2>
      <p className="mt-2 text-slate-600">
        Counterdesk imports two years of invoices, supplier bills, credits and orders from your ERP and compares them after every update. Access is read-only, and the reports use fixed rules, not AI.
      </p>
      <ul className="mt-4 grid gap-x-8 gap-y-1.5 sm:grid-cols-2">
        {Object.values(MONEY_WORDS).map((w) => (
          <li key={w.name} className="flex gap-2">
            <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
            {w.name}
          </li>
        ))}
      </ul>
      <p className="mt-4 text-slate-600">
        Managers and admins can see the reports. Turning them off deletes the imported records and all exceptions.
      </p>
      {isAdmin ? (
        <button type="button" disabled={busy} onClick={() => turn(true)} className="btn btn-primary mt-5">
          Turn on exception reports
        </button>
      ) : (
        <p className="mt-5 font-semibold">An admin can turn this on.</p>
      )}
    </section>
  );
}

/** The exception reports: what in the ERP's records needs a second look, with the documents behind it. */
export function ExceptionsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const [status, setStatus] = useState<Status>('open');
  const [opened, setOpened] = useState<MoneyKind | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['money', 'overview'],
    queryFn: () => apiFetch<Overview>('/v1/money'),
    refetchInterval: (q) => (q.state.data?.coverage.on && q.state.data.coverage.kinds.some((k) => !k.isComplete && !k.unavailable) ? 10_000 : false),
  });

  const turn = async (on: boolean) => {
    if (!on && !window.confirm('Turn off exception reports? This deletes the imported records and all exceptions, including your notes. Your ERP is not changed.')) return;
    setBusy(true);
    try {
      await apiFetch('/v1/money/records', { method: 'POST', body: JSON.stringify({ on }) });
      notify('success', on ? 'Import started' : 'Exception reports turned off and records deleted');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'This was not saved. Try again.');
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['money'] });
    }
  };

  const checks = data?.checks ?? [];
  const count = (s: Status) => checks.reduce((n, c) => n + c[s].count, 0);
  const shown = checks.filter((c) => c[status].count > 0);
  const clear = checks.filter((c) => c.open.count === 0 && !c.whyNot);
  const silent = checks.filter((c) => c.whyNot);
  const reading = data?.coverage.kinds.some((k) => !k.isComplete && !k.unavailable);

  return (
    <div className="min-h-full">
      <PageHeader title="Exceptions" subtitle="Bills, invoices, orders and stock in your ERP that need review." />
      <div className="page space-y-6">
        {isLoading ? (
          <Loading what="the reports" />
        ) : isError || !data ? (
          <EmptyState icon={FileWarning} title="The reports could not be loaded" description="Reload the page to try again." />
        ) : !data.coverage.on ? (
          <TurnOn provider={data.coverage.provider} busy={busy} turn={(on) => void turn(on)} />
        ) : (
          <>
            <Tabs
              label="What to show"
              items={[
                { id: 'open', label: tab('Open', count('open')) },
                { id: 'done', label: tab('Resolved', count('done')) },
                { id: 'dismissed', label: tab('Dismissed', count('dismissed')) },
              ]}
              value={status}
              onChange={(s) => {
                setStatus(s);
                setOpened(null);
              }}
            />
            {shown.length === 0 ? (
              <EmptyState
                icon={CircleCheck}
                title={status !== 'open' ? `No ${status === 'done' ? 'resolved' : 'dismissed'} exceptions` : reading ? 'Importing your records' : 'No open exceptions'}
                description={status !== 'open' ? 'Exceptions you resolve or dismiss are kept here.' : reading ? 'Exceptions appear here as your records are imported. This can take from a few minutes to an hour.' : 'The reports run again after every update from your ERP.'}
              />
            ) : (
              <div className="space-y-6">
                {MONEY_GROUPS.map((group) => {
                  const reports = shown.filter((c) => MONEY_WORDS[c.kind].group === group);
                  if (reports.length === 0) return null;
                  return (
                    <section key={group}>
                      <h2 className="mb-2 font-semibold">{group}</h2>
                      <ul className="sheet divide-y divide-slate-200 overflow-hidden">
                        {reports.map((c) => {
                          const words = MONEY_WORDS[c.kind];
                          const isOpen = opened === c.kind;
                          return (
                            <li key={c.kind}>
                              <h3>
                                <button
                                  type="button"
                                  aria-expanded={isOpen}
                                  onClick={() => setOpened(isOpen ? null : c.kind)}
                                  className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-3 text-left -outline-offset-2 hover:bg-blue-50 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_1rem] sm:px-5"
                                >
                                  <span>
                                    <span className="font-semibold">{words.name}</span>
                                    <span className="ml-2 text-slate-600 tabular-nums">{c[status].count.toLocaleString('en-US')}</span>
                                  </span>
                                  <span className="text-slate-600 max-sm:col-start-1 sm:text-right">
                                    <span className="font-semibold text-slate-900 tabular-nums">{formatMoney(c[status].amount)}</span> {words.amount}
                                  </span>
                                  <ChevronDown aria-hidden className={`h-4 w-4 text-slate-500 max-sm:col-start-2 max-sm:row-start-1 ${isOpen ? 'rotate-180' : ''}`} />
                                </button>
                              </h3>
                              {isOpen && <Check kind={c.kind} status={status} />}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </div>
            )}

            {status === 'open' && (clear.length > 0 || silent.length > 0) && (
              <section className="grid gap-6 sm:grid-cols-2">
                {clear.length > 0 && (
                  <div>
                    <h2 className="mb-2 font-semibold">No exceptions</h2>
                    <ul className="space-y-1.5 text-slate-600">
                      {clear.map((c) => (
                        <li key={c.kind}>{MONEY_WORDS[c.kind].name}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {silent.length > 0 && (
                  <div>
                    <h2 className="mb-2 font-semibold">Not available</h2>
                    <ul className="space-y-1.5">
                      {silent.map((c) => (
                        <li key={c.kind}>
                          {MONEY_WORDS[c.kind].name}
                          <span className="block text-sm text-slate-600">{c.whyNot}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}

            <section>
              <h2 className="mb-2 font-semibold">Imported records</h2>
              <ul className="sheet divide-y divide-slate-200 text-sm">
                {data.coverage.kinds.map((k) => (
                  <li key={k.kind} className="flex flex-wrap justify-between gap-x-6 px-4 py-2 sm:px-5">
                    <span>{NAMES[k.kind]}</span>
                    <span className="text-slate-600">
                      {k.unavailable ?? (k.readBackTo ? `${k.count.toLocaleString('en-US')} since ${formatDate(k.readBackTo)}${k.isComplete ? '' : ', still importing'}` : 'Not imported yet')}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600">
                <span>{data.coverage.readAt ? `Last updated ${formatDateTime(data.coverage.readAt)}. Updated every hour.` : 'The first import starts within a few minutes.'}</span>
                {can('admin:connectors') && (
                  <button type="button" disabled={busy} onClick={() => void turn(false)} className="btn">
                    Turn off exception reports
                  </button>
                )}
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
