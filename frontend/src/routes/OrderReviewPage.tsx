import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { SenderWarning } from '../components/SenderWarning';
import { HexMark } from '../components/HexMark';
import { ConfirmDialog } from '../components/Modal';
import { PageHeader, StatusBadge, Unopened, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { type ErpWriteResult, finishErpWrite } from '../lib/erp';
import { formatMoney, formatQty, formatUnitPrice } from '../lib/format';
import { ChangeDetailsDialog, ChangeLineDialog } from './order-dialogs';
import { CatalogDialog, EmailTextDialog } from './workbench/dialogs';
import type { Suggestion } from './workbench/types';

interface Difference {
  id: string;
  kind: string;
  severity: string;
  message: string;
  resolved_at: string | null;
  resolution: string | null;
  order_line_id: string | null;
  data?: { needsChoice?: boolean; alternatives?: Suggestion[]; quoteLines?: Array<{ quoteLineId: string; text: string }>; version?: number; quoteId?: string; orderQty?: string | null } | null;
}

export interface OrderLine {
  id: string;
  line_no: number;
  raw_text: string;
  qty: string | null;
  uom: string | null;
  unit_price: string | null;
  sku: string | null;
  name: string | null;
  /** What it will cost with the answers given so far. Null while something about it is open. */
  price: string | null;
  priceQty?: string;
  priceUom?: string;
  amount: string | null;
}

interface Order {
  id: string;
  rfq_id: string;
  buyer_po_number: string | null;
  header: { source?: string; acceptedBy?: string | null };
  status: string;
  customer_id: string | null;
  customer: { name: string } | null;
  linkedQuote: { id: string; quote_number: string; rfq_id: string | null } | null;
  quote_version: number | null;
  /** The order names no quote. This one has the same items. */
  quoteGuessed: boolean;
  sender: { name: string | null; address: string } | null;
  senderDoubted: boolean;
  lines: OrderLine[];
  freight: string | null;
  total: string | null;
  problems: string[];
  shipTo: string | null;
  paymentTerms: string | null;
  currency: string | null;
  exported_at: string | null;
  fileOutdated: boolean;
  erp: { status: string; reference: string | null; differences: string[] } | null;
  differences: Difference[];
}

const RESOLVED: Record<string, string> = {
  accept_po: 'Following the purchase order',
  keep_quote: 'Keeping the quoted terms',
  remove_line: 'Line removed',
  choose_item: 'Item chosen',
  waive: 'Ignored',
  second_order: 'A second order',
  ignore_quote: 'Quote number ignored',
  keep_version: 'They ordered from this version',
  checked: 'File checked',
};

/** The answers that make sense for each kind of difference. */
export function answersFor(d: Pick<Difference, 'kind' | 'data'>): Array<{ resolution: string; label: string }> {
  if (d.data?.needsChoice) return [{ resolution: 'remove_line', label: 'Remove line' }];
  if (d.kind === 'NEW_LINE') {
    return [
      { resolution: 'accept_po', label: 'Add it to the order' },
      { resolution: 'remove_line', label: 'Remove line' },
    ];
  }
  if (d.kind.startsWith('PRICE_')) {
    return [
      { resolution: 'keep_quote', label: 'Keep our price' },
      { resolution: 'accept_po', label: 'Accept their price' },
    ];
  }
  if (d.kind === 'QTY_CHANGED') {
    return [
      // What cannot be read cannot be used.
      ...(d.data?.orderQty === null ? [] : [{ resolution: 'accept_po', label: 'Use the ordered quantity' }]),
      { resolution: 'keep_quote', label: 'Use the quoted quantity' },
    ];
  }
  if (d.kind === 'FILE_NOT_READ') return [{ resolution: 'checked', label: 'I checked the file' }];
  if (d.kind === 'SHIP_TO_CHANGED') {
    return [
      { resolution: 'accept_po', label: 'Ship to the new address' },
      { resolution: 'keep_quote', label: 'Keep the quoted address' },
    ];
  }
  if (d.kind === 'MISSING_LINE') return [{ resolution: 'accept_po', label: 'Leave it out' }];
  if (d.kind === 'QUOTE_NOT_THEIRS') return [{ resolution: 'ignore_quote', label: 'Ignore the quote number' }];
  if (d.kind === 'NEWER_VERSION') return d.data?.version ? [{ resolution: 'keep_version', label: 'They ordered from this version' }] : [];
  if (d.kind === 'DUPLICATE_PO' || d.kind === 'ACCEPTED_ONLINE') return [{ resolution: 'second_order', label: 'It is a second order' }];
  if (d.kind === 'QUOTE_EXPIRED') return [{ resolution: 'accept_po', label: 'Honor the quoted price' }];
  return [{ resolution: 'accept_po', label: 'Follow the purchase order' }];
}

export function OrderReviewPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const { notify } = useToast();
  const canEdit = useAuth().can('quote:edit');
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [letter, setLetter] = useState<{ to: string | null; subject: string; body: string } | null>(null);
  const [searching, setSearching] = useState<Difference | null>(null);
  const [changing, setChanging] = useState<OrderLine | null>(null);
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState<'cancel' | 'quote' | null>(null);
  const [otherQuote, setOtherQuote] = useState(false);

  const { data, error: loadError, refetch } = useQuery({ queryKey: ['order', id], queryFn: () => apiFetch<Order>(`/v1/orders/${id}`) });
  const live = data?.status === 'pending_review' || data?.status === 'approved';
  const unlinked = Boolean(live && !data?.linkedQuote);
  const choosing = unlinked || Boolean(live && (data?.quoteGuessed || otherQuote));
  const { data: quotes } = useQuery({
    queryKey: ['order', id, 'quotes'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; quoteNumber: string; customerName: string | null }> }>(`/v1/orders/${id}/quotes`),
    enabled: choosing,
  });

  if (!data) return <Unopened what="the order" error={loadError} onRetry={() => void refetch()} back={{ to: '/orders', label: 'Back to orders' }} />;

  const run = async <T,>(work: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    setError(null);
    try {
      return await work();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server. Nothing was changed.');
      return null;
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['order', id] });
      void qc.invalidateQueries({ queryKey: ['orders'] });
    }
  };
  const post = (path: string, body?: object) =>
    run(() => apiFetch<ErpWriteResult>(`/v1/orders/${id}/${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) }));
  const linkTo = (quotationId: string) =>
    void post('link', { quotationId }).then((r) => {
      if (r) setOtherQuote(false);
    });
  const askForQuote = async () => {
    const ok = await run(() => apiFetch(`/v1/rfqs/${data!.rfq_id}/quote-instead`, { method: 'POST' }));
    setAsking(null);
    if (!ok) return;
    qc.removeQueries({ queryKey: ['rfq', data!.rfq_id] });
    navigate(`/rfq/${data!.rfq_id}`);
  };

  const confirmToBuyer = async () => {
    setError(null);
    try {
      setLetter(await apiFetch(`/v1/orders/${id}/confirmation`));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server. Try again.');
    }
  };

  const accepted = data.header.source === 'buyer_acceptance';
  const canChange = canEdit && live;
  const currency = data.currency ?? undefined;
  const open = data.differences.filter((d) => !d.resolved_at);
  const mustSettle = open.filter((d) => d.severity === 'critical').length;
  const done = data.differences.filter((d) => d.resolved_at);

  return (
    <div className="min-h-full pb-10">
      <PageHeader
        title={
          accepted
            ? `Accepted online${data.header.acceptedBy ? ` by ${data.header.acceptedBy}` : ''}${data.buyer_po_number ? `, PO ${data.buyer_po_number}` : ''}`
            : `Purchase order ${data.buyer_po_number ?? 'without a number'}`
        }
        subtitle={[data.customer?.name ?? 'Customer not known', data.sender && `from ${data.sender.name ? `${data.sender.name}, ` : ''}${data.sender.address}`].filter(Boolean).join(', ')}
        actions={
          <>
            <StatusBadge value={data.status} />
            {data.linkedQuote && (
              <Link to={`/quote/${data.linkedQuote.id}/preview`} className="btn">
                Open quote {data.linkedQuote.quote_number}
              </Link>
            )}
            {canEdit && data.status === 'pending_review' && (
              <button
                type="button"
                disabled={busy || mustSettle > 0}
                onClick={() => void post('approve').then((r) => r && notify('success', 'Order approved'))}
                className="btn btn-primary"
              >
                {mustSettle > 0 ? `Resolve ${mustSettle} to approve` : 'Approve order'}
              </button>
            )}
            {canEdit && ['approved', 'written'].includes(data.status) && !unlinked && (
              <button type="button" className="btn" onClick={() => void confirmToBuyer()}>
                Confirm to the buyer
              </button>
            )}
            {canEdit && data.status === 'approved' && (
              <button
                type="button"
                disabled={busy || unlinked}
                onClick={() =>
                  void post('write').then((r) => {
                    if (!r) return;
                    const { kind, message } = finishErpWrite('Sales order', r);
                    notify(kind, message);
                  })
                }
                className={data.exported_at ? 'btn' : 'btn btn-primary'}
              >
                {data.exported_at || data.fileOutdated ? 'Save the file again' : 'Create the sales order'}
              </button>
            )}
            {canEdit && data.status === 'approved' && (
              <button type="button" disabled={busy} className="btn" onClick={() => void post('entered').then((r) => r && notify('success', 'Marked as entered'))}>
                Already in our ERP
              </button>
            )}
            {canEdit && data.status === 'cancelled' && (
              <button type="button" disabled={busy} className="btn" onClick={() => void post('reopen').then((r) => r && notify('success', 'The order is open again'))}>
                Reopen the order
              </button>
            )}
          </>
        }
      />
      {data.senderDoubted && data.sender && (
        <div className="mb-4">
          <SenderWarning address={data.sender.address} />
        </div>
      )}

      <div className="page space-y-6">
        {error && (
          <p role="alert" className="rounded-lg bg-red-50 px-4 py-2.5 text-sm font-medium text-red-800">
            {error}
          </p>
        )}

        {data.status === 'cancelled' && <p className="rounded-xl bg-slate-100 px-4 py-3 text-sm">This order is cancelled. Nothing is sent to your ERP.</p>}

        {choosing && canEdit && (
          <section className={`rounded-xl p-4 ${unlinked || data.quoteGuessed ? 'bg-amber-200' : 'border border-slate-200 bg-white'}`}>
            {data.quoteGuessed && data.linkedQuote ? (
              <>
                <h2 className="font-semibold">Is this the order for quote {data.linkedQuote.quote_number}?</h2>
                <p className="mb-2 text-sm">The order names no quote. This quote has the same items, so it is compared with it.</p>
                <button type="button" disabled={busy} className="btn btn-primary mb-3" onClick={() => linkTo(data.linkedQuote!.id)}>
                  Yes, it is
                </button>
              </>
            ) : (
              <>
                <h2 className="font-semibold">Which quote does this order answer?</h2>
                <p className="mb-2 text-sm">{unlinked ? 'Without a quote there are no agreed prices to check it against.' : 'The order is compared again with the quote you choose.'}</p>
              </>
            )}
            <select
              aria-label="Quote this order answers"
              className="field max-w-md"
              value=""
              disabled={busy}
              onChange={(e) => linkTo(e.target.value)}
            >
              <option value="" disabled>
                {data.quoteGuessed ? 'No, choose another quote' : data.customer ? `Choose a quote to ${data.customer.name}` : 'Choose a quote'}
              </option>
              {quotes?.items.filter((q) => q.id !== data.linkedQuote?.id).map((q) => (
                <option key={q.id} value={q.id}>
                  {q.quoteNumber}, {q.customerName ?? 'no customer'}
                </option>
              ))}
            </select>
          </section>
        )}

        {data.fileOutdated && data.status !== 'cancelled' && (
          <p className="rounded-xl bg-amber-200 px-4 py-3 text-sm">
            This order was changed after its file was saved. {data.status === 'approved' ? 'Save' : 'Approve it and save'} the file again. If the old one is in your ERP already, correct the order there.
          </p>
        )}
        {data.status === 'approved' && !unlinked && !data.exported_at && !data.fileOutdated && (
          <p className="rounded-xl bg-amber-200 px-4 py-3 text-sm">Approved, but not in your ERP yet. Create the sales order, or say that it is there already.</p>
        )}
        {data.erp && data.erp.status === 'SUCCESS' && data.erp.differences.length > 0 && (
          <section className="rounded-xl bg-amber-200 px-4 py-3 text-sm">
            <h2 className="font-semibold">Sales order {data.erp.reference} is in the ERP, but check it there</h2>
            <ul>{data.erp.differences.map((d) => <li key={d}>{d}.</li>)}</ul>
          </section>
        )}

        {open.length > 0 && (
          <section aria-labelledby="diff-heading">
            <h2 id="diff-heading" className="mb-2 text-lg font-semibold">
              {!data.linkedQuote ? 'To settle first' : open.length === 1 ? 'One difference from the quote' : `${open.length} differences from the quote`}
            </h2>
            {canEdit && data.status === 'pending_review' && mustSettle === 0 && (
              <p className="mb-2 text-sm text-slate-600">
                None of these stop you. Approving uses the quantities they ordered at the prices you quoted.
              </p>
            )}
            <ul className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
              {open.map((d) => (
                <li key={d.id} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                  {d.severity === 'critical' && <HexMark state="open" className="mt-0.5 h-5 w-5" />}
                  <div className={`min-w-0 flex-1 ${d.data?.needsChoice ? '' : 'flex flex-wrap items-center justify-between gap-x-4'}`}>
                    <p>{d.message}</p>
                    {d.data?.needsChoice && (
                      <ul className="mt-2 divide-y divide-slate-200 border-y border-slate-200">
                        {d.data.alternatives?.map((a) => (
                          <li key={a.catalogItemId} className="flex items-center justify-between gap-4 py-2 text-sm">
                            <span className="min-w-0">
                              <span className="block font-semibold">{a.sku}</span>
                              <span className="block truncate text-xs text-slate-600">{a.name}</span>
                            </span>
                            {canEdit && (
                              <button
                                type="button"
                                disabled={busy}
                                className="btn btn-quiet"
                                onClick={() => void post('resolve', { diffId: d.id, catalogItemId: a.catalogItemId })}
                              >
                                Use
                              </button>
                            )}
                          </li>
                        ))}
                        {d.data.quoteLines?.map((q) => (
                          <li key={q.quoteLineId} className="flex items-center justify-between gap-4 py-2 text-sm">
                            <span className="min-w-0">
                              <span className="block font-semibold">{q.text}</span>
                              <span className="block text-xs text-slate-600">On the quote, not in the catalog</span>
                            </span>
                            {canEdit && (
                              <button type="button" disabled={busy} className="btn btn-quiet" onClick={() => void post('resolve', { diffId: d.id, quoteLineId: q.quoteLineId })}>
                                Use
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {canChange && (
                      <div className={d.data?.needsChoice ? '-ml-3 mt-1 flex flex-wrap' : 'flex flex-wrap'}>
                        {d.data?.needsChoice && (
                          <button type="button" className="btn btn-quiet" onClick={() => setSearching(d)}>
                            Search the catalog
                          </button>
                        )}
                        {d.kind === 'NEWER_VERSION' && d.data?.version && (
                          <button type="button" disabled={busy} className="btn btn-quiet" onClick={() => void post('link', { quotationId: d.data!.quoteId, version: d.data!.version })}>
                            Check against version {d.data.version}
                          </button>
                        )}
                        {answersFor(d).map((a) => (
                          <button
                            key={a.resolution}
                            type="button"
                            disabled={busy}
                            className="btn btn-quiet"
                            onClick={() => void post('resolve', { diffId: d.id, resolution: a.resolution })}
                          >
                            {a.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {data.linkedQuote && data.differences.length === 0 && (
          <p className="flex items-center gap-2 font-medium text-emerald-700">
            <HexMark state="settled" className="h-5 w-5" /> The order agrees with version {data.quote_version} of quote {data.linkedQuote.quote_number}.
          </p>
        )}

        {data.problems.length > 0 && (
          <section className="rounded-xl bg-amber-200 px-4 py-3 text-sm">
            <h2 className="font-semibold">Not in the total yet</h2>
            <ul>{data.problems.map((p) => <li key={p}>{p.replace(/\.$/, '')}.</li>)}</ul>
          </section>
        )}

        <section aria-labelledby="order-lines">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 id="order-lines" className="text-lg font-semibold">
              What they ordered
            </h2>
            {canChange && (
              <button type="button" className="btn btn-quiet" onClick={() => setEditing(true)}>
                {accepted ? 'Change the PO number' : 'Change PO number or address'}
              </button>
            )}
          </div>
          <dl className="mb-3 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-slate-600">PO number</dt>
              <dd className="font-medium">{data.buyer_po_number ?? 'They gave none'}</dd>
            </div>
            <div>
              <dt className="text-slate-600">Ship to</dt>
              <dd className="font-medium">{data.shipTo ?? 'Not given'}</dd>
            </div>
            <div>
              <dt className="text-slate-600">Payment terms</dt>
              <dd className="font-medium">{data.paymentTerms ?? 'Not given'}</dd>
            </div>
          </dl>
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 text-xs text-slate-600">
                <tr>
                  <th className="w-10 px-4 py-2 font-medium">Line</th>
                  <th className="px-2 py-2 font-medium">Item</th>
                  <th className="px-4 py-2 text-right font-medium">Ordered</th>
                  <th className="px-4 py-2 text-right font-medium">Their price</th>
                  <th className="px-4 py-2 text-right font-medium">Our price</th>
                  <th className="px-4 py-2 text-right font-medium">Amount</th>
                  {canChange && !accepted && <th className="py-2 pr-2"><span className="sr-only">Change</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {data.lines.map((l) => (
                  <tr key={l.id} className="align-top">
                    <td className="px-4 py-2.5 text-slate-500 tabular-nums">{l.line_no}</td>
                    <td className="px-2 py-2.5">
                      {l.sku && <span className="block font-semibold">{l.sku}</span>}
                      <span className="block">{l.name ?? l.raw_text}</span>
                      {l.name && l.name !== l.raw_text && <span className="block text-xs text-slate-600">They wrote “{l.raw_text}”</span>}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                      {l.qty ? formatQty(l.qty) : 'No quantity'} {l.uom ?? ''}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">{l.unit_price ? formatUnitPrice(l.unit_price, currency) : 'None given'}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">{l.price ? `${formatUnitPrice(l.price, currency)} / ${l.priceUom}` : ''}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right font-medium tabular-nums">{l.amount ? formatMoney(l.amount, currency) : 'Not in the total'}</td>
                    {canChange && !accepted && (
                      <td className="py-1.5 pr-2 text-right">
                        <button type="button" className="btn btn-quiet" aria-label={`Change line ${l.line_no}`} onClick={() => setChanging(l)}>
                          Change
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              {data.total !== null && (
                <tfoot className="border-t border-slate-300">
                  {data.freight !== null && (
                    <tr>
                      <td colSpan={5} className="px-4 pt-2.5 text-right">Freight</td>
                      <td className="px-4 pt-2.5 text-right tabular-nums">{formatMoney(data.freight, currency)}</td>
                    </tr>
                  )}
                  <tr className="font-semibold">
                    <td colSpan={5} className="px-4 py-2.5 text-right">Order total</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{formatMoney(data.total, currency)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </section>

        {done.length > 0 && (
          <section aria-labelledby="settled-diffs">
            <h2 id="settled-diffs" className="mb-2 text-lg font-semibold">
              Settled
            </h2>
            <ul className="space-y-1 text-sm">
              {done.map((d) => (
                <li key={d.id} className="text-slate-600">
                  {d.message.replace(/\.$/, '')}. <span className="font-medium text-slate-900">{RESOLVED[d.resolution ?? ''] ?? d.resolution}</span>
                  {canChange && d.resolution !== 'choose_item' && (
                    <button type="button" disabled={busy} className="link ml-2" aria-label={`Change the answer to: ${d.message}`} onClick={() => void post('reconsider', { diffId: d.id })}>
                      Change
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {canChange && (
          <div className="flex flex-wrap gap-x-2 border-t border-slate-200 pt-4">
            {data.linkedQuote && !choosing && !accepted && (
              <button type="button" className="btn btn-quiet" onClick={() => setOtherQuote(true)}>
                It answers another quote
              </button>
            )}
            {!accepted && data.status === 'pending_review' && (
              <button type="button" className="btn btn-quiet" onClick={() => setAsking('quote')}>
                This is a request for a quote
              </button>
            )}
            <button type="button" className="btn btn-quiet" onClick={() => setAsking('cancel')}>
              Cancel this order
            </button>
          </div>
        )}
      </div>

      {changing && (
        <ChangeLineDialog
          line={changing}
          busy={busy}
          problem={error}
          onClose={() => setChanging(null)}
          onSave={async (change) => {
            const ok = await run(() => apiFetch(`/v1/orders/${id}/lines/${changing.id}`, { method: 'PATCH', body: JSON.stringify(change) }));
            if (ok) setChanging(null);
          }}
        />
      )}
      {editing && (
        <ChangeDetailsDialog
          poNumber={data.buyer_po_number}
          shipTo={accepted ? undefined : data.shipTo}
          busy={busy}
          problem={error}
          onClose={() => setEditing(false)}
          onSave={async (change) => {
            const ok = await run(() => apiFetch(`/v1/orders/${id}`, { method: 'PATCH', body: JSON.stringify(change) }));
            if (ok) setEditing(false);
          }}
        />
      )}
      {asking === 'cancel' && (
        <ConfirmDialog
          title="Cancel this order?"
          text="For an order that the buyer withdrew or sent twice. It is not carried out, and the buyer is not told. You can reopen it later."
          action="Cancel the order"
          onClose={() => setAsking(null)}
          onConfirm={async () => {
            const ok = await post('cancel');
            setAsking(null);
            if (ok) notify('success', 'Order cancelled');
          }}
        />
      )}
      {asking === 'quote' && (
        <ConfirmDialog
          title="Is this a request for a quote?"
          text="The email is read again as a request, and a quote is drafted. This order goes away."
          action="Draft a quote"
          onClose={() => setAsking(null)}
          onConfirm={askForQuote}
        />
      )}

      {letter && (
        <EmailTextDialog
          title="Order confirmation"
          draft={letter}
          onClose={() => setLetter(null)}
          onCopy={() => {
            void navigator.clipboard.writeText(`${letter.subject}\n\n${letter.body}`);
            notify('success', 'Copied');
            setLetter(null);
          }}
        />
      )}
      {searching && (
        <CatalogDialog
          line={null}
          title="Choose the item they ordered"
          start={data.lines.find((l) => l.id === searching.order_line_id)?.raw_text}
          onClose={() => setSearching(null)}
          onPick={(item) => {
            const diffId = searching.id;
            setSearching(null);
            void post('resolve', { diffId, catalogItemId: item.id });
          }}
        />
      )}
    </div>
  );
}
