import React, { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ERP_DOCUMENT_WORDS, type ErpDocumentKind, MONEY_GROUPS, MONEY_WORDS, type MoneyColumn, type MoneyKind, type MoneyLimits, type MoneyProof } from '@cd/contracts';
import { ChevronDown, CircleCheck, Download, FileWarning, SlidersHorizontal } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, Loading, LoadFailed, PageHeader, Tabs, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate, formatDateTime, formatMoney, formatQty, formatUnitPrice, inUsualCurrency } from '../lib/format';
import { useTeam } from '../lib/team';
import { LimitsForm } from './ExceptionLimits';

type Status = 'open' | 'done' | 'dismissed';
/** What the page shows. `mine` is what is open and assigned to whoever looks. */
type View = Status | 'mine';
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
  checks: Array<{ kind: MoneyKind; whyNot: string | null; failedAt: string | null; limits: MoneyLimits } & Record<View, Sum>>;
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
  assignedTo: { id: string; name: string } | null;
}

const AT_ONCE = 20;
const VIEWS: View[] = ['open', 'mine', 'done', 'dismissed'];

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

/** Whose job it is. Changed by the people who see all reports. */
function AssignTo({ label, value, busy, assign }: { label: string; value: string | null; busy: boolean; assign: (to: string | null) => void }) {
  const { data } = useTeam();
  return (
    <select aria-label={label} disabled={busy || !data} value={value ?? ''} onChange={(e) => assign(e.target.value || null)} className="field w-auto max-w-full py-1.5">
      <option value="">Not assigned</option>
      {data?.items.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function FindingRow({ finding, settle, assign, busy }: { finding: Finding; busy: boolean; settle: (id: string, status: Status, note?: string) => Promise<void>; assign: (to: string | null) => void }) {
  const canAssign = useAuth().can('money:view');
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
      {finding.status === 'open' && finding.assignedTo && canAssign && <p className="mt-1 text-sm text-slate-600">Assigned to {finding.assignedTo.name}</p>}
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
                {canAssign && (
                  <label className="flex items-center gap-2 text-sm text-slate-600 sm:ml-auto">
                    Assigned to
                    <AssignTo label={`Assign ${proof.title}`} value={finding.assignedTo?.id ?? null} busy={busy} assign={assign} />
                  </label>
                )}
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

function Check({ kind, view, limits, count, editLimits }: { kind: MoneyKind; view: View; limits: MoneyLimits; count: number; editLimits: () => void }) {
  const { can } = useAuth();
  const status = view === 'mine' ? 'open' : view;
  const which = `kind=${kind}&status=${status}&mine=${view === 'mine'}`;
  const qc = useQueryClient();
  const { notify } = useToast();
  const [shown, setShown] = useState(AT_ONCE);
  const [busy, setBusy] = useState(false);
  const { data } = useQuery({
    queryKey: ['money', 'findings', which, shown],
    queryFn: () => apiFetch<{ items: Finding[]; total: number }>(`/v1/money/findings?${which}&limit=${shown}`),
    placeholderData: keepPreviousData,
  });
  const save = async (path: string, body: object, said: string) => {
    setBusy(true);
    try {
      await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
      notify('success', said);
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'This was not saved. Try again.');
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['money'] });
    }
  };
  const settle = (id: string, to: Status, note?: string) =>
    save(`/v1/money/findings/${id}`, { status: to, note: note?.trim() || null }, to === 'open' ? 'Exception reopened' : to === 'done' ? 'Marked as resolved' : 'Exception dismissed');
  const words = MONEY_WORDS[kind];
  return (
    <div className="border-t border-slate-200">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 bg-slate-50 px-4 py-3 text-sm text-slate-600 sm:px-5">
        <div className="max-w-prose">
          <p>{inUsualCurrency(words.how(limits))}</p>
          {status === 'open' && <p className="mt-1">{words.next}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view === 'open' && can('money:view') && count > 1 && <AssignAll count={count} busy={busy} assign={(to, said) => void save('/v1/money/assign', { kind, to }, said)} />}
          {can('thresholds:manage') && (
            <button type="button" className="btn" onClick={editLimits}>
              <SlidersHorizontal className="h-3.5 w-3.5" /> Limits
            </button>
          )}
          <a href={`/v1/money/findings.csv?${which}`} className="btn">
            <Download className="h-3.5 w-3.5" /> Download CSV
          </a>
        </div>
      </div>
      {!data ? (
        <div className="px-5 pb-4">
          <Loading what="the list" />
        </div>
      ) : (
        <ul className="divide-y divide-slate-200 border-t border-slate-200">
          {data.items.map((f) => (
            <FindingRow key={f.id} finding={f} busy={busy} settle={settle} assign={(to) => void save('/v1/money/assign', { id: f.id, to }, to ? 'Exception assigned' : 'No longer assigned')} />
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

/** Gives every open exception of a report to one person. */
function AssignAll({ count, busy, assign }: { count: number; busy: boolean; assign: (to: string | null, said: string) => void }) {
  const { data } = useTeam();
  return (
    <select
      aria-label={`Assign all ${count} exceptions`}
      disabled={busy || !data}
      value=""
      onChange={(e) => {
        const to = data?.items.find((p) => p.id === e.target.value);
        assign(to?.id ?? null, to ? `All ${count} assigned to ${to.name}` : `All ${count} no longer assigned`);
      }}
      className="field w-auto py-1.5"
    >
      <option value="" disabled>
        Assign all {count.toLocaleString('en-US')}
      </option>
      {data?.items.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
      <option value="nobody">Nobody</option>
    </select>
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
        action={isAdmin ? <Link to="/settings/erp" className="btn btn-primary">Connect your ERP</Link> : undefined}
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

/** A report with nothing to open. Its limits can still be changed. */
function ReportName({ kind, edit }: { kind: MoneyKind; edit?: (kind: MoneyKind) => void }) {
  const { name } = MONEY_WORDS[kind];
  return edit ? (
    <button type="button" className="link text-left" aria-label={`Limits of ${name}`} onClick={() => edit(kind)}>
      {name}
    </button>
  ) : (
    <>{name}</>
  );
}

/** The exception reports: what in the ERP's records needs a second look, with the documents behind it. */
export function ExceptionsPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const seesAll = can('money:view');
  const [params, setParams] = useSearchParams();
  const view = VIEWS.find((v) => v === params.get('show')) ?? 'open';
  const [limitsOf, setLimitsOf] = useState<MoneyKind | null>(null);
  const [opened, setOpened] = useState<MoneyKind | null>(null);
  const [busy, setBusy] = useState(false);
  const { data, isLoading, refetch } = useQuery({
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
  const count = (s: View) => checks.reduce((n, c) => n + c[s].count, 0);
  const shown = checks.filter((c) => c[view].count > 0);
  const clear = checks.filter((c) => c.limits.on && c.open.count === 0 && !c.whyNot && !c.failedAt);
  const silent = checks.filter((c) => c.limits.on && (c.whyNot || c.failedAt));
  const off = checks.filter((c) => !c.limits.on);
  const limited = checks.find((c) => c.kind === limitsOf);
  const reading = data?.coverage.kinds.some((k) => !k.isComplete && !k.unavailable);

  return (
    <div className="min-h-full">
      <PageHeader title="Exceptions" subtitle={seesAll ? 'Bills, invoices, orders and stock in your ERP that need review.' : 'What your manager asked you to look into.'} />
      <div className="page space-y-6">
        {isLoading ? (
          <Loading what="the reports" />
        ) : !data ? (
          <LoadFailed what="the reports" onRetry={() => void refetch()} />
        ) : !data.coverage.on && seesAll ? (
          <TurnOn provider={data.coverage.provider} busy={busy} turn={(on) => void turn(on)} />
        ) : (
          <>
            <Tabs
              label="What to show"
              items={[
                { id: 'open', label: tab('Open', count('open')) },
                ...(seesAll ? [{ id: 'mine' as const, label: tab('Assigned to me', count('mine')) }] : []),
                { id: 'done', label: tab('Resolved', count('done')) },
                { id: 'dismissed', label: tab('Dismissed', count('dismissed')) },
              ]}
              value={view === 'mine' && !seesAll ? 'open' : view}
              onChange={(v) => {
                setParams(v === 'open' ? {} : { show: v }, { replace: true });
                setOpened(null);
              }}
            />
            {shown.length === 0 ? (
              <EmptyState
                icon={CircleCheck}
                title={view === 'mine' || (view === 'open' && !seesAll) ? 'Nothing is assigned to you' : view !== 'open' ? `No ${view === 'done' ? 'resolved' : 'dismissed'} exceptions` : reading ? 'Importing your records' : 'No open exceptions'}
                description={view === 'mine' || (view === 'open' && !seesAll) ? 'Exceptions a manager assigns to you appear here.' : view !== 'open' ? 'Exceptions you resolve or dismiss are kept here.' : reading ? 'Exceptions appear here as your records are imported. This can take from a few minutes to an hour.' : 'The reports run again after every update from your ERP.'}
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
                                    <span className="ml-2 text-slate-600 tabular-nums">{c[view].count.toLocaleString('en-US')}</span>
                                  </span>
                                  <span className="text-slate-600 max-sm:col-start-1 sm:text-right">
                                    <span className="font-semibold text-slate-900 tabular-nums">{formatMoney(c[view].amount)}</span> {words.amount}
                                  </span>
                                  <ChevronDown aria-hidden className={`h-4 w-4 text-slate-500 max-sm:col-start-2 max-sm:row-start-1 ${isOpen ? 'rotate-180' : ''}`} />
                                </button>
                              </h3>
                              {isOpen && <Check kind={c.kind} view={view} limits={c.limits} count={c[view].count} editLimits={() => setLimitsOf(c.kind)} />}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </div>
            )}

            {view === 'open' && seesAll && (clear.length > 0 || silent.length > 0 || off.length > 0) && (
              <section className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                {clear.length > 0 && (
                  <div>
                    <h2 className="mb-2 font-semibold">No exceptions</h2>
                    <ul className="space-y-1.5 text-slate-600">
                      {clear.map((c) => (
                        <li key={c.kind}>
                          <ReportName kind={c.kind} edit={can('thresholds:manage') ? setLimitsOf : undefined} />
                        </li>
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
                          <span className="block text-sm text-slate-600">{c.whyNot ?? `The last check did not finish, on ${formatDateTime(c.failedAt!)}. It runs again with the next update.`}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {off.length > 0 && (
                  <div>
                    <h2 className="mb-2 font-semibold">Turned off</h2>
                    <ul className="space-y-1.5 text-slate-600">
                      {off.map((c) => (
                        <li key={c.kind}>
                          <ReportName kind={c.kind} edit={can('thresholds:manage') ? setLimitsOf : undefined} />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}

            {seesAll && <section>
              <h2 className="mb-2 font-semibold">Imported records</h2>
              <ul className="sheet divide-y divide-slate-200 text-sm">
                {data.coverage.kinds.map((k) => (
                  <li key={k.kind} className="flex flex-wrap justify-between gap-x-6 px-4 py-2 sm:px-5">
                    <span>{ERP_DOCUMENT_WORDS[k.kind as ErpDocumentKind]}</span>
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
            </section>}
          </>
        )}
      </div>
      {limited && <LimitsForm key={limited.kind} kind={limited.kind} limits={limited.limits} onClose={() => setLimitsOf(null)} />}
    </div>
  );
}
