import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { HexMark } from '../components/HexMark';
import { ConfirmDialog } from '../components/Modal';
import { StatusBadge, Unopened, usePageTitle, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate, formatMoney, formatPct, formatRelativeAge } from '../lib/format';
import { typedNumber } from '../lib/typed-number';
import { CustomerPicker } from './workbench/CustomerPicker';
import {
  CatalogDialog,
  CloseRequestDialog,
  EmailTextDialog,
  HeaderDialog,
  LineNoteDialog,
  OwnPriceDialog,
  ShortcutsDialog,
  SubstitutesDialog,
  SuppliersDialog,
} from './workbench/dialogs';
import { AskedChanges } from './workbench/AskedChanges';
import { GoesWith } from './workbench/GoesWith';
import { type LineActions, OpenLine } from './workbench/OpenLine';
import type { PriceMemory } from './workbench/PriceHint';
import { SettledLine } from './workbench/SettledLine';
import { SourcePane } from './workbench/SourcePane';
import { isBlocking, lineState, type QuoteIssue, type QuoteLine, type RfqDetail } from './workbench/types';

type Dialog =
  | { kind: 'search'; lineId: string | null }
  | { kind: 'substitutes'; lineId: string }
  | { kind: 'suppliers'; lineId: string }
  | { kind: 'header' }
  | { kind: 'price'; lineId: string | null }
  | { kind: 'note'; lineId: string }
  | { kind: 'remove'; lineId: string }
  | { kind: 'shortcuts' }
  | { kind: 'close' }
  | { kind: 'buyer'; draft: { subject: string; body: string } };

interface UndoStep {
  lineId: string;
  patch: { qty?: string; uom?: string; unitPrice?: string | null };
}

const NO_ISSUES: QuoteIssue[] = [];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function WorkbenchPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const canEdit = can('quote:edit');
  const canSend = can('quote:send');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<'qty' | 'price' | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [undo, setUndo] = useState<UndoStep[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickingCustomer, setPickingCustomer] = useState(false);

  const { data, error: loadError, refetch } = useQuery({
    queryKey: ['rfq', id],
    queryFn: () => apiFetch<RfqDetail>(`/v1/rfqs/${id}`),
    // The live connection says when the quote is there. Some company networks cut it, so the page also asks.
    // Some requests never get a quote, such as a change to an earlier one, so it asks less after a few minutes.
    refetchInterval: (q) =>
      q.state.data && !q.state.data.quote && !['failed', 'closed', 'needs_buyer'].includes(q.state.data.rfq.status) ? (q.state.dataUpdateCount < 120 ? 2_000 : 60_000) : false,
  });

  const quote = data?.quote ?? null;
  const version = quote?.version;
  usePageTitle(data ? [quote?.quotation.quote_number, data.rfq.message.subject || 'No subject'].filter(Boolean).join(', ') : null);
  const { data: priceMemory } = useQuery({
    queryKey: ['price-memory', quote?.quotation.id, version?.row_version],
    queryFn: () => apiFetch<{ lines: PriceMemory[] }>(`/v1/quotes/${quote!.quotation.id}/price-memory`),
    enabled: Boolean(quote),
  });
  const final = Boolean(version?.frozen_at);
  // Nothing on the page can be changed: the quote is final, or this person may only look.
  const frozen = final || !canEdit;

  const { open, settled, ordered, issuesOf, quoteIssues, needsManager } = useMemo(() => {
    const byLine = new Map<string, QuoteIssue[]>();
    const forQuote: QuoteIssue[] = [];
    for (const i of version?.exceptions ?? []) {
      if (i.line_id) byLine.set(i.line_id, [...(byLine.get(i.line_id) ?? []), i]);
      else forQuote.push(i);
    }
    const lines = version?.lines ?? [];
    const issues = (l: QuoteLine) => byLine.get(l.id) ?? NO_ISSUES;
    const openLines = lines.filter((l) => lineState(issues(l)) === 'open');
    const rest = lines.filter((l) => lineState(issues(l)) !== 'open');
    return {
      open: openLines,
      settled: rest,
      ordered: [...openLines, ...rest],
      issuesOf: issues,
      quoteIssues: forQuote,
      needsManager: (version?.exceptions ?? []).some((i) => i.severity === 'critical' && !isBlocking(i)),
    };
  }, [version]);

  const customerUnknown = quoteIssues.some((i) => i.code === 'CUSTOMER_UNKNOWN');
  const unread = quoteIssues.find((i) => i.code === 'FILE_NOT_READ');
  const blockers = open.length + (customerUnknown ? 1 : 0) + (unread ? 1 : 0);
  const openIds = useMemo(() => new Set(open.map((l) => l.id)), [open]);
  const selected = ordered.find((l) => l.id === selectedId) ?? null;

  // Start on the first question, and move to the next one when a question is settled.
  useEffect(() => {
    if (!selectedId && open[0]) setSelectedId(open[0].id);
  }, [open, selectedId]);

  const change = async (fn: () => Promise<unknown>, done?: string) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      if (done) notify('success', done);
      return true;
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.code === 'VERSION_CONFLICT'
            ? 'Someone else changed this quote. It now shows their version; make your change again.'
            : err.message
          : 'Could not reach the server. Your change was not saved.',
      );
      return false;
    } finally {
      await qc.invalidateQueries({ queryKey: ['rfq', id] });
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      setBusy(false);
    }
  };

  const send = (path: string, method: string, body: Record<string, unknown> = {}) =>
    apiFetch(`/v1/quotes/${quote!.quotation.id}${path}`, {
      method,
      body: JSON.stringify({ rowVersion: version!.row_version, ...body }),
    });

  const pickCustomer = (customerId: string) => {
    setPickingCustomer(false);
    void change(() => send('/header', 'PATCH', { customerId }));
  };

  const closeRequest = async (reason: string) => {
    if (await change(() => apiFetch(`/v1/rfqs/${id}/close`, { method: 'POST', body: JSON.stringify({ reason }) }), 'Request closed. It is under Requests, Closed.')) navigate('/inbox');
  };

  const quoteInstead = () => void change(() => apiFetch(`/v1/rfqs/${id}/quote-instead`, { method: 'POST' }), 'The email is read as a request for a quote');
  const readAgain = () =>
    void change(() => apiFetch(`/v1/rfqs/${id}/retry`, { method: 'POST' }), 'Reading it again. The quote appears here when it is done.');

  const applyChanges = async (quoteRfqId: string | null) => {
    const ok = await change(() => apiFetch(`/v1/rfqs/${id}/apply-changes`, { method: 'POST' }), 'Changes made. Check the quote and approve it.');
    if (ok && quoteRfqId) {
      await qc.invalidateQueries({ queryKey: ['rfq', quoteRfqId] });
      navigate(`/rfq/${quoteRfqId}`);
    }
  };

  const patchLine = async (line: QuoteLine, patch: UndoStep['patch'], back: UndoStep['patch']) => {
    const ok = await change(() => send(`/lines/${line.id}`, 'PATCH', patch));
    if (ok) setUndo((s) => [...s.slice(-19), { lineId: line.id, patch: back }]);
  };

  /** Opens a dialog. What went wrong before it has nothing to do with it. */
  const ask = (d: Dialog) => {
    setError(null);
    setDialog(d);
  };
  /** Closes the dialog once it is saved. Until then what was typed stays. */
  const saveFrom = async (fn: () => Promise<unknown>, done?: string) => {
    const ok = await change(fn, done);
    if (ok) setDialog(null);
    return ok;
  };

  const actions: LineActions = {
    pick: async (lineId, catalogItemId, substitute) => {
      const next = open.find((l) => l.id !== lineId);
      const wasOpen = openIds.has(lineId);
      const ok = await change(() => send(`/lines/${lineId}/swap`, 'POST', { catalogItemId, substitute }));
      if (ok && wasOpen && next) setSelectedId(next.id);
    },
    search: (lineId) => ask({ kind: 'search', lineId }),
    substitutes: (line) => ask({ kind: 'substitutes', lineId: line.id }),
    sendToSuppliers: (lineId) => ask({ kind: 'suppliers', lineId }),
    remove: (lineId) => ask({ kind: 'remove', lineId }),
    setPrice: (line) => ask({ kind: 'price', lineId: line.id }),
    note: (line) => ask({ kind: 'note', lineId: line.id }),
    editQty: (line, value) => {
      const [, number = '', uom] = value.match(/^([\d.,]+)\s*([a-z]+)?$/i) ?? [];
      const qty = typedNumber(number);
      if (!qty) {
        setError(`“${value}” is not a quantity. Write a number, with a unit if it changes, such as 24 or 2 BX.`);
        return;
      }
      void patchLine(
        line,
        { qty, ...(uom ? { uom } : {}) },
        // A typed price is converted with the unit. Putting it back means the very price that was there.
        line.price_source === 'MANUAL' && uom
          ? { qty: line.qty, uom: line.uom, unitPrice: line.unit_price }
          : { qty: line.requested_qty ?? line.qty, uom: line.requested_uom ?? line.uom },
      );
    },
    editPrice: (line, value) => {
      const price = typedNumber(value.replace(/^\s*[A-Z]{0,2}[$£€]/, ''));
      if (!price) {
        setError(`“${value}” is not a price. Write it like 12.50 or 1,250.00.`);
        return;
      }
      void patchLine(line, { unitPrice: price }, { unitPrice: line.price_source === 'MANUAL' ? line.unit_price : null });
    },
  };

  // The same functions on every draw, so that a long list is not drawn again for one opened box.
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  const [rowActions] = useState<LineActions>(() => ({
    pick: (lineId, catalogItemId, substitute) => latest.current.pick(lineId, catalogItemId, substitute),
    search: (lineId) => latest.current.search(lineId),
    editQty: (line, value) => latest.current.editQty(line, value),
    editPrice: (line, value) => latest.current.editPrice(line, value),
    remove: (lineId) => latest.current.remove(lineId),
    setPrice: (line) => latest.current.setPrice(line),
    note: (line) => latest.current.note(line),
    sendToSuppliers: (lineId) => latest.current.sendToSuppliers(lineId),
    substitutes: (line) => latest.current.substitutes(line),
  }));
  const memoryOf = useMemo(() => new Map(priceMemory?.lines.map((m) => [m.lineId, m])), [priceMemory]);
  const editDone = useCallback(() => setEditing(null), []);
  const toggle = useCallback((lineId: string) => setSelectedId((cur) => (cur === lineId ? null : lineId)), []);

  const undoLast = () => {
    const last = undo.at(-1);
    if (!last || frozen) return;
    setUndo((s) => s.slice(0, -1));
    void change(() => send(`/lines/${last.lineId}`, 'PATCH', last.patch));
  };

  const submit = async () => {
    if (!quote || frozen || blockers > 0 || busy) return;
    const ok = await change(
      () => send('/submit', 'POST'),
      needsManager ? 'Sent to a manager to approve' : undefined,
    );
    if (ok && !needsManager) navigate(`/quote/${quote.quotation.id}/preview?send`);
  };

  const askBuyer = async () => {
    try {
      const draft = await apiFetch<{ subject: string; body: string }>(`/v1/rfqs/${id}/clarify`, { method: 'POST' });
      ask({ kind: 'buyer', draft });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not write the question. Try again.');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Also the search, which opens from anywhere.
      if (dialog || document.querySelector('dialog[open]')) return;
      const target = e.target as HTMLElement | null;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key === 'Enter') {
        e.preventDefault();
        void submit();
        return;
      }
      if (target?.closest('input, textarea, select')) return;
      if (mod) {
        if (e.key.toLowerCase() === 'z') {
          e.preventDefault();
          undoLast();
        }
        return;
      }
      const at = ordered.findIndex((l) => l.id === selectedId);
      const key = e.key.toLowerCase();
      const go = (l: QuoteLine | undefined) => l && setSelectedId(l.id);
      if (key === '?') setDialog({ kind: 'shortcuts' });
      else if (key === 'c' && quote && !frozen) {
        if (!customerUnknown) setPickingCustomer(true);
        setTimeout(() => document.getElementById('customer-search')?.focus());
      }
      else if (key === 'j') go(ordered[Math.min(ordered.length - 1, at + 1)]);
      else if (key === 'k') go(ordered[Math.max(0, at - 1)]);
      else if (key === 'e') go(open.find((_, i) => i > open.findIndex((l) => l.id === selectedId)) ?? open[0]);
      else if (!selected || frozen || busy) return;
      else if (key === '/') ask({ kind: 'search', lineId: selected.id });
      else if (/^[1-5]$/.test(key) && openIds.has(selected.id)) {
        const s = selected.alternatives?.[Number(key) - 1];
        if (s) actions.pick(selected.id, s.catalogItemId);
      } else if (key === 'q') setEditing('qty');
      else if (key === 'p') setEditing('price');
      else if (key === 'delete') actions.remove(selected.id);
      else return;
      e.preventDefault();
    };
    // Before the search of the whole app, which also listens for "/".
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!data) return <Unopened what="the request" error={loadError} onRetry={() => void refetch()} back={{ to: '/inbox', label: 'Back to requests' }} />;
  if (data.orderId && !quote) return <Navigate to={`/orders/${data.orderId}`} replace />;

  const { rfq } = data;
  const answer = !quote && rfq.status === 'needs_attention' ? rfq.header?.changes : undefined;
  const guess = rfq.header?.customerGuess;
  // A sent quote ends as won or lost, and a purchase order as an order.
  const canClose = rfq.status !== 'closed' && !['sent', 'awaiting_approval'].includes(quote?.quotation.status ?? '') && rfq.intent !== 'PURCHASE_ORDER';
  const lineById = (lineId: string | null) => ordered.find((l) => l.id === lineId) ?? null;
  const currency = version?.header.currency ?? undefined;
  const rowProps = (line: QuoteLine) => ({
    line,
    issues: issuesOf(line),
    selected: line.id === selectedId,
    frozen: frozen || busy,
    canEdit,
    actions: rowActions,
  });

  /** Where the prices are from, and what is said about the whole quote. */
  const notes = quote && version && (
    <>
      <div className="text-xs text-slate-600">
        {/* A price somebody typed is from neither, and a warning about the prices says it already. */}
        {version.lines.some((l) => l.price_source !== 'MANUAL' && Number(l.unit_price) > 0) &&
          !quoteIssues.some((i) => i.code === 'PRICES_NOT_LIVE' && i.severity !== 'info') &&
          (!version.prices_live
            ? 'Prices are from your item list. '
            : version.live_snapshot_at
              ? `Prices are from the ERP, ${formatRelativeAge(version.live_snapshot_at)} ago. `
              : 'Prices are from the ERP. ')}
        {!frozen && (
          <button
            type="button"
            disabled={busy}
            className="font-medium text-blue-700 hover:underline"
            onClick={() => void change(() => send('/refresh-live', 'POST'), 'Prices and stock refreshed')}
          >
            Refresh prices
          </button>
        )}
      </div>
      {quoteIssues
        .filter((i) => i.severity !== 'info' && i.code !== 'CUSTOMER_UNKNOWN' && i.code !== 'FILE_NOT_READ')
        .map((i) => (
          <div key={i.id} className={`text-sm ${i.severity === 'critical' ? 'font-medium text-red-700' : 'text-amber-700'}`}>
            {i.message}
          </div>
        ))}
    </>
  );

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 bg-white px-4 py-3">
        <Link to="/inbox" aria-label="Back to requests" className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100">
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0 flex-1 basis-60">
          <h1 className="truncate text-lg font-semibold leading-tight">{rfq.message.subject || 'No subject'}</h1>
          <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-600">
            <span className="tabular-nums">{quote?.quotation.quote_number ?? (answer && data.about ? `Answer to ${data.about.quoteNumber}` : 'No quote yet')}</span>
            {version && version.version > 1 && <span>version {version.version}</span>}
            {!['plan.ended', 'limit.reached'].includes(rfq.failure_code ?? '') && <StatusBadge value={rfq.status === 'closed' ? 'closed' : (version?.status ?? rfq.status)} />}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && (
            <button type="button" className="btn btn-quiet hidden lg:inline-flex" onClick={() => setDialog({ kind: 'shortcuts' })}>
              Shortcuts
            </button>
          )}
          {canEdit && rfq.status === 'closed' && quote && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void change(() => apiFetch(`/v1/rfqs/${id}/retry`, { method: 'POST' }), 'Request reopened')}>
              Reopen
            </button>
          )}
          {canEdit && !answer && canClose && (
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => ask({ kind: 'close' })}>
              Close request
            </button>
          )}
          {quote && canEdit && (
            <button type="button" className="btn" onClick={() => void askBuyer()}>
              Ask the buyer
            </button>
          )}
          {quote && !final && (
            <Link to={`/quote/${quote.quotation.id}/preview`} className="btn">
              Preview
            </Link>
          )}
          {quote && final && canEdit && (
            <button type="button" className="btn" disabled={busy} onClick={() => void change(() => send('/new-version', 'POST'), 'New version ready to edit')}>
              Change this quote
            </button>
          )}
        </div>
      </header>

      {/* An open dialog says it itself. */}
      {error && !dialog && (
        <div role="alert" className="flex items-center justify-between gap-4 bg-red-50 px-5 py-2 text-sm font-medium text-red-800">
          {error}
          <button type="button" onClick={() => setError(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {data.about && !answer && (
        <p className="bg-amber-200 px-5 py-2 text-sm">
          This email is about quote{' '}
          <Link to={`/quote/${data.about.quotationId}/preview`} className="font-semibold underline">
            {data.about.quoteNumber}
          </Link>
          .{canEdit && ' To change that quote, open it and choose “Change this quote”.'}
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-auto lg:grid lg:grid-cols-[minmax(17rem,0.55fr)_minmax(0,1.45fr)] lg:overflow-hidden xl:grid-cols-[minmax(20rem,0.6fr)_minmax(0,1.4fr)]">
        <div className="shrink-0 border-b border-slate-200 lg:flex lg:shrink lg:min-h-0 lg:flex-col lg:border-b-0 lg:border-r [&>section]:max-h-72 lg:[&>section]:max-h-none lg:[&>section]:flex-1">
          <SourcePane rfq={rfq} lines={version?.lines ?? []} selectedId={selectedId} openIds={openIds} onSelect={setSelectedId} />
        </div>

        <div className="flex min-w-0 shrink-0 flex-col lg:min-h-0 lg:shrink">
          <div className="min-h-0 flex-1 bg-slate-50 px-4 py-4 lg:overflow-auto">
            {answer && data.about ? (
              <AskedChanges
                changes={answer}
                unclear={rfq.header?.unclear ?? []}
                about={data.about}
                busy={busy}
                canEdit={canEdit}
                onApply={() => void applyChanges(data.about!.rfqId)}
                onSeparate={() => void change(() => apiFetch(`/v1/rfqs/${id}/quote-separately`, { method: 'POST' }), 'Reading it as a request of its own')}
                onDone={async () => {
                  if (await change(() => apiFetch(`/v1/rfqs/${id}/close`, { method: 'POST', body: JSON.stringify({ reason: 'answered' }) }))) navigate('/inbox');
                }}
              />
            ) : !quote || !version ? (
              <NoQuoteYet rfq={rfq} reason={data.failureReason} busy={busy} onReadAgain={canEdit ? readAgain : undefined} onQuoteInstead={canEdit ? quoteInstead : undefined} />
            ) : (
              <>
                <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 px-1 text-sm">
                  {!customerUnknown && (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{data.customerName ?? 'No customer'}</span>
                      {!frozen && (
                        <button type="button" className="text-blue-700 underline" onClick={() => setPickingCustomer((p) => !p)}>
                          {pickingCustomer ? 'Keep this customer' : 'Change'}
                        </button>
                      )}
                    </span>
                  )}
                  <span className="text-slate-600">
                    Ship to <span className="text-slate-900">{version.header.shipTo ?? 'not given'}</span>
                  </span>
                  <span className="text-slate-600">
                    Valid until <span className="text-slate-900 tabular-nums">{version.header.validUntil ? formatDate(version.header.validUntil) : 'not set'}</span>
                  </span>
                  {!frozen && (
                    <button type="button" className="font-medium text-blue-700 hover:underline" onClick={() => ask({ kind: 'header' })}>
                      Edit details
                    </button>
                  )}
                </div>
                {pickingCustomer && !customerUnknown && (
                  <div className="mb-4 px-1">
                    <CustomerPicker disabled={frozen || busy} address={data.buyer.address} onPick={pickCustomer} />
                  </div>
                )}

                {blockers > 0 && (
                  <section aria-labelledby="open-heading" className="mb-5 rounded-2xl bg-amber-200 p-2">
                    <h2 id="open-heading" className="px-2 pb-2 pt-1 text-lg font-semibold">
                      {canEdit ? (blockers === 1 ? '1 item needs review' : `${blockers} items need review`) : blockers === 1 ? '1 open item' : `${blockers} open items`}
                    </h2>
                    <ul className="space-y-2">
                      {customerUnknown && (
                        <li className="rounded-xl bg-white px-4 py-4">
                          <div className="flex items-start gap-3">
                            <HexMark state="open" className="mt-0.5 h-5 w-5" />
                            <div>
                              <h3 className="font-semibold">Which customer is this?</h3>
                              <p className="mb-2 text-sm text-slate-600">
                                {data.buyer.address ? (guess ? '' : `${data.buyer.address} is not on file. `) : 'The request does not say who it is from. '}Prices depend on the customer.
                              </p>
                              {guess && (
                                <p className="mb-3 text-sm">
                                  It may be <strong>{guess.name}</strong>, because {guess.reason}.{' '}
                                  {!frozen && (
                                    <button type="button" className="btn ml-1" disabled={busy} onClick={() => pickCustomer(guess.id)}>
                                      Use {guess.name}
                                    </button>
                                  )}
                                </p>
                              )}
                              {!frozen && <CustomerPicker disabled={busy} address={data.buyer.address} onPick={pickCustomer} />}
                            </div>
                          </div>
                        </li>
                      )}
                      {unread && (
                        <li className="rounded-xl bg-white px-4 py-4">
                          <div className="flex items-start gap-3">
                            <HexMark state="open" className="mt-0.5 h-5 w-5" />
                            <div>
                              <h3 className="font-semibold">A file could not be read in full</h3>
                              <p className="mb-3 text-sm text-slate-600">{unread.message} Open it beside the email, and add what is missing.</p>
                              {!frozen && (
                                <button type="button" className="btn" disabled={busy} onClick={() => void change(() => send('/header', 'PATCH', { filesChecked: true }), 'Marked as checked')}>
                                  I have checked the file
                                </button>
                              )}
                            </div>
                          </div>
                        </li>
                      )}
                      {open.map((l) => (
                        <OpenLine key={l.id} {...rowProps(l)} onSelect={setSelectedId} />
                      ))}
                    </ul>
                  </section>
                )}

                <section aria-labelledby="settled-heading">
                  <div className="flex items-end justify-between px-1 pb-2">
                    <h2 id="settled-heading" className="text-lg font-semibold">
                      {settled.length === 0 ? 'No lines resolved yet' : `${plural(settled.length, 'line')} ready`}
                    </h2>
                    {!frozen && (
                      <button type="button" className="btn btn-quiet" onClick={() => ask({ kind: 'search', lineId: null })}>
                        Add a line
                      </button>
                    )}
                  </div>
                  {settled.length > 0 && (
                    <ul className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
                      {settled.map((l) => (
                        <SettledLine
                          key={l.id}
                          {...rowProps(l)}
                          currency={currency}
                          memory={memoryOf.get(l.id)}
                          editing={l.id === selectedId ? editing : null}
                          onEditDone={editDone}
                          onSelect={toggle}
                          decided={final}
                        />
                      ))}
                    </ul>
                  )}
                </section>
                <div className="mt-4 space-y-2 px-1 sm:hidden">{notes}</div>
                {!frozen && settled.length > 0 && (
                  <GoesWith
                    quotationId={quote.quotation.id}
                    rowVersion={version.row_version}
                    disabled={busy}
                    onAdd={(i) => void change(() => send('/lines', 'POST', { catalogItemId: i.id, qty: '1', uom: i.baseUom }), `${i.sku} added. Set its quantity.`)}
                  />
                )}
              </>
            )}
          </div>

          {quote && version && (
            <footer className="sticky bottom-0 flex flex-wrap items-center sm:flex-nowrap gap-x-6 gap-y-2 border-t border-slate-200 bg-white px-5 py-3">
              <div>
                <div className="text-xl font-semibold leading-tight tabular-nums">{formatMoney(version.total, currency)}</div>
                <div className="text-xs text-slate-600 tabular-nums">
                  {open.length > 0 && 'so far, '}
                  {Number(version.freight_amount) > 0 && `with ${formatMoney(version.freight_amount, currency)} freight, `}
                  {version.blended_margin == null ? 'margin unknown' : `${formatPct(version.blended_margin)} margin`}
                </div>
              </div>
              <div className="hidden min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-1 sm:flex">{notes}</div>
              {final ? (
                <Link to={`/quote/${quote.quotation.id}/preview${version.status === 'approved' && canSend ? '?send' : ''}`} className="btn btn-primary ml-auto shrink-0 px-5 py-2.5 text-sm">
                  {version.status === 'approved' && canSend ? 'Send the quote' : 'Open the quote'}
                </Link>
              ) : (
                canEdit && (
                  <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={busy || blockers > 0 || version.lines.length === 0}
                    className="btn btn-primary ml-auto shrink-0 px-5 py-2.5 text-sm"
                  >
                    {blockers > 0 ? `${blockers} left to review` : needsManager ? 'Send to a manager' : canSend ? 'Approve and send' : 'Approve'}
                  </button>
                )
              )}
            </footer>
          )}
        </div>
      </div>

      {dialog?.kind === 'search' && (
        <CatalogDialog
          line={lineById(dialog.lineId)}
          onOutside={() => ask({ kind: 'price', lineId: dialog.lineId })}
          onClose={() => setDialog(null)}
          onPick={(item) => {
            setDialog(null);
            if (dialog.lineId) actions.pick(dialog.lineId, item.id);
            // No price is sent: the server prices the item for this customer.
            else void change(() => send('/lines', 'POST', { catalogItemId: item.id, qty: '1', uom: item.base_uom }), 'Line added');
          }}
        />
      )}
      {dialog?.kind === 'substitutes' && lineById(dialog.lineId) && (
        <SubstitutesDialog
          line={lineById(dialog.lineId)!}
          onClose={() => setDialog(null)}
          onPick={(item) => {
            setDialog(null);
            actions.pick(dialog.lineId, item.id, true);
          }}
        />
      )}
      {dialog?.kind === 'suppliers' && (
        <SuppliersDialog
          lines={ordered}
          initial={[dialog.lineId]}
          problem={error}
          busy={busy}
          onClose={() => setDialog(null)}
          onSend={async (lineIds, vendorIds) => {
            if (await saveFrom(() => send('/vendor-requests', 'POST', { lineIds, vendorIds }), 'Supplier request drafted')) navigate('/sourcing');
          }}
        />
      )}
      {dialog?.kind === 'header' && version && (
        <HeaderDialog
          version={version}
          problem={error}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(patch) => void saveFrom(() => send('/header', 'PATCH', { ...patch }), 'Details saved')}
        />
      )}
      {dialog?.kind === 'price' && (
        <OwnPriceDialog
          line={lineById(dialog.lineId)}
          problem={error}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={({ text, ...p }) =>
            void saveFrom(
              () => (dialog.lineId ? send(`/lines/${dialog.lineId}`, 'PATCH', { ...p, ...(text ? { description: text } : {}) }) : send('/lines', 'POST', { rawBuyerText: text, ...p })),
              dialog.lineId ? undefined : 'Line added',
            )
          }
        />
      )}
      {dialog?.kind === 'note' && lineById(dialog.lineId) && (
        <LineNoteDialog
          line={lineById(dialog.lineId)!}
          problem={error}
          busy={busy}
          onClose={() => setDialog(null)}
          onSave={(patch) => void saveFrom(() => send(`/lines/${dialog.lineId}`, 'PATCH', { ...patch }), 'Line saved')}
        />
      )}
      {dialog?.kind === 'remove' && lineById(dialog.lineId) && (
        <ConfirmDialog
          title={`Remove line ${lineById(dialog.lineId)!.line_no}?`}
          text={`“${lineById(dialog.lineId)!.raw_buyer_text ?? lineById(dialog.lineId)!.description_snapshot}” will not be on the quote. You can add the item again, with its quantity and price.`}
          action="Remove line"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await change(() => send(`/lines/${dialog.lineId}`, 'DELETE'));
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === 'buyer' && (
        <EmailTextDialog
          title="Question for the buyer"
          draft={{ to: data.buyer.address, ...dialog.draft }}
          onClose={() => setDialog(null)}
          onCopy={() => {
            void navigator.clipboard.writeText(`${dialog.draft.subject}\n\n${dialog.draft.body}`);
            notify('success', 'Copied. Come back and say so once you have sent it.');
          }}
          onSent={() => void saveFrom(() => apiFetch(`/v1/rfqs/${id}/clarify/sent`, { method: 'POST' }), 'Waiting for the buyer’s answer')}
        />
      )}
      {dialog?.kind === 'close' && <CloseRequestDialog problem={error} busy={busy} onClose={() => setDialog(null)} onSave={(reason) => void closeRequest(reason)} />}
      {dialog?.kind === 'shortcuts' && <ShortcutsDialog onClose={() => setDialog(null)} />}
    </div>
  );
}

/** What stands in the place of the quote: it is being read, it failed, or it was put away. */
function NoQuoteYet({
  rfq,
  reason,
  busy,
  onReadAgain,
  onQuoteInstead,
}: {
  rfq: RfqDetail['rfq'];
  reason: string | null;
  busy: boolean;
  onReadAgain?: () => void;
  onQuoteInstead?: () => void;
}) {
  const again = (label: string) =>
    onReadAgain && (
      <button type="button" className="btn btn-primary mt-3" disabled={busy} onClick={onReadAgain}>
        {label}
      </button>
    );
  if (rfq.failure_code === 'plan.ended') {
    return (
      <div>
        <h2 className="font-semibold">This email is kept for you</h2>
        <p className="text-slate-600">It came in after your company’s plan ended, so no quote was drafted. That happens by itself as soon as the plan runs again.</p>
      </div>
    );
  }
  if (rfq.failure_code === 'limit.reached') {
    return (
      <div>
        <h2 className="font-semibold">This request will be read within a day</h2>
        <p className="text-slate-600">Your company has used up today’s limit for reading requests. The original is here, so you can answer an urgent one yourself.</p>
      </div>
    );
  }
  if (rfq.status === 'failed') {
    return (
      <div>
        <h2 className="font-semibold">This request could not be read</h2>
        <p className="text-slate-600">{reason ?? 'Something went wrong while reading it.'} The original is still here.</p>
        <div className="flex flex-wrap items-center gap-2">
          {again('Read it again')}
          {rfq.intent === 'PURCHASE_ORDER' && onQuoteInstead && (
            <button type="button" className="btn mt-3" disabled={busy} onClick={onQuoteInstead}>
              It is a request for a quote
            </button>
          )}
        </div>
      </div>
    );
  }
  if (rfq.failure_code === 'duplicate' && rfq.status === 'closed') {
    return (
      <div>
        <h2 className="font-semibold">The same message came in less than a day before</h2>
        <p className="text-slate-600">So it was put away as a copy. If the buyer wants the items again, quote it.</p>
        {again('Quote this one too')}
      </div>
    );
  }
  if (rfq.status === 'closed') {
    return (
      <div>
        <p className="text-slate-600">This request is closed and has no quote.</p>
        {again('Reopen it')}
      </div>
    );
  }
  const slow = Date.now() - new Date(rfq.received_at).getTime() > 10 * 60_000;
  return (
    <div>
      <p className="text-slate-600">
        {slow ? 'This is taking longer than usual. It is tried again by itself.' : 'Reading the request. The quote appears here when it is done, usually within a minute.'}
      </p>
      {slow && again('Try again now')}
    </div>
  );
}
