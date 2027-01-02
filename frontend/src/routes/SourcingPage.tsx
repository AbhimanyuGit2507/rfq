import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Truck } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { useAuth } from '../lib/auth';
import { Modal } from '../components/Modal';
import { EmptyState, Listed, PageHeader, SectionCard, StatusBadge, useToast } from '../components/ui';
import { formatDate, formatMoney, formatQty, formatUnitPrice, usualSign } from '../lib/format';
import { useList } from '../lib/list';

interface VendorRequest {
  id: string;
  vendor_id: string;
  quoteNumber: string | null;
  rfqId: string | null;
  status: string;
  needed_by: string | null;
  email_subject: string | null;
  email_body: string | null;
  lines: Array<{ id: string; line_ref: string; description: string; qty: string; uom: string }>;
  quotes: Array<{
    id: string;
    valid_until: string | null;
    freight_amount: string | null;
    lines: Array<{ id: string; vendor_request_line_id: string | null; unit_price: string; uom: string | null; moq: string | null; lead_time_days: number | null; selected: boolean }>;
  }>;
}

export function SourcingPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const canEdit = can('quote:edit');
  const [adding, setAdding] = useState(false);
  const [vendorNameDraft, setVendorName] = useState('');
  const [vendorCode, setVendorCode] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [replyMap, setReplyMap] = useState<Record<string, { text: string; freight: string }>>({});
  const [markupMap, setMarkupMap] = useState<Record<string, string>>({});

  const { data: vendors, isError: vendorsFailed } = useQuery({
    queryKey: ['vendors'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; erp_vendor_id: string; name: string; emails: string[] }> }>('/v1/vendors'),
  });

  const list = useList<VendorRequest>(['vendor-requests'], '/v1/vendor-requests');
  /** Prices in a reply that belong to none of the lines asked for. */
  const [unplaced, setUnplaced] = useState<Record<string, string[]>>({});

  const createVendor = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/vendors', {
        method: 'POST',
        body: JSON.stringify({
          erpVendorId: vendorCode,
          name: vendorNameDraft,
          emails: vendorEmail ? [vendorEmail] : [],
        }),
      });
      setVendorName('');
      setVendorCode('');
      setVendorEmail('');
      setAdding(false);
      notify('success', 'Supplier added');
      void qc.invalidateQueries({ queryKey: ['vendors'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The supplier was not added. Try again.');
    }
  };

  const parseReply = async (vrId: string) => {
    const entry = replyMap[vrId] ?? { text: '', freight: '' };
    if (!entry.text.trim()) return;
    try {
      const read = await apiFetch<{ lines: unknown[]; unplacedLines: string[]; unitAssumed: string[] }>(`/v1/vendor-requests/${vrId}/parse-reply`, {
        method: 'POST',
        body: JSON.stringify({
          replyText: entry.text,
          ...(entry.freight.trim() ? { freightAmount: entry.freight.trim() } : {}),
        }),
      });
      setUnplaced((m) => ({ ...m, [vrId]: read.unplacedLines }));
      if (read.lines.length === 0) notify('error', 'No price in the reply could be matched to a line you asked for.');
      else if (read.unitAssumed.length) notify('info', `The reply names no unit, so it is taken as you asked. ${read.unitAssumed.join('. ')}. Check this with the supplier.`);
      else notify('success', 'Supplier reply read. Check the prices.');
      void qc.invalidateQueries({ queryKey: ['vendor-requests'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The reply could not be read. Try again.');
    }
  };

  const applyQuote = async (vqId: string) => {
    const markupPct = markupMap[vqId] ?? '25';
    try {
      await apiFetch(`/v1/vendor-quotes/${vqId}/apply`, {
        method: 'POST',
        body: JSON.stringify({ markupPct }),
      });
      notify('success', `Cost plus ${markupPct}% added to the quote`);
      void qc.invalidateQueries({ queryKey: ['vendor-requests'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The cost was not added to the quote. Try again.');
    }
  };

  const vendorName = (id: string) => vendors?.items.find((v) => v.id === id)?.name;

  return (
    <div className="min-h-full">
      <PageHeader
        title="Supplier quotes"
        subtitle="Ask suppliers for a price, paste in the reply and use the cost in your quote."
        actions={
          can('rules:manage') && (
            <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
              Add a supplier
            </button>
          )
        }
      />

      <div className="page grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
        <Listed
          list={list}
          what="supplier requests"
          empty={
          <EmptyState
            icon={Truck}
            title="No supplier requests yet"
            description="Open a request and choose “Request supplier price” on a line. The email is written for you."
          />
          }
        >
          {(items) => (
          <ul className="space-y-5">
            {items.map((vr) => (
              <li key={vr.id} className="sheet">
                <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4">
                  <h2 className="flex flex-wrap items-center gap-2.5 font-semibold">
                    {vendorName(vr.vendor_id) ?? 'Supplier'} <StatusBadge value={vr.status} />
                    {vr.quoteNumber && (
                      <span className="font-normal text-slate-600">
                        for{' '}
                        {vr.rfqId ? (
                          <Link to={`/rfq/${vr.rfqId}`} className="link">
                            quote {vr.quoteNumber}
                          </Link>
                        ) : (
                          `quote ${vr.quoteNumber}`
                        )}
                      </span>
                    )}
                  </h2>
                  {vr.email_body && (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(`${vr.email_subject ?? ''}\n\n${vr.email_body ?? ''}`);
                        notify('success', 'Email copied');
                      }}
                      className="btn"
                    >
                      <Copy className="h-3.5 w-3.5" /> Copy the email
                    </button>
                  )}
                </div>

                <ul className="mt-3 divide-y divide-slate-100 px-5">
                  {vr.lines.map((l) => (
                    <li key={l.id} className="flex justify-between gap-4 py-2">
                      <span>{l.description}</span>
                      <span className="shrink-0 tabular-nums">
                        {formatQty(l.qty)} {l.uom.toUpperCase()}
                      </span>
                    </li>
                  ))}
                </ul>
                {vr.email_body && (
                  <details className="px-5 pb-1 pt-2">
                    <summary className="link cursor-pointer">Read the email</summary>
                    <p className="mt-2 font-semibold">{vr.email_subject}</p>
                    <p className="max-w-prose whitespace-pre-wrap text-slate-700">{vr.email_body}</p>
                  </details>
                )}

                {Boolean(unplaced[vr.id]?.length) && (
                  <div role="alert" className="mx-5 mt-3 rounded-lg bg-amber-200 px-4 py-2.5">
                    <p className="font-semibold">Prices in the reply that fit none of these lines</p>
                    <p>{unplaced[vr.id]!.join(', ')}. Read the reply, and enter them on the quote by hand if you need them.</p>
                  </div>
                )}
                {vr.quotes.map((vq) => (
                  <div key={vq.id} className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 px-5 py-3">
                    <span className="flex items-center gap-2.5">
                      {vq.lines.some((l) => l.selected) && <StatusBadge value="used" />}
                      <span className="tabular-nums">
                        {vq.lines.length === 0
                          ? 'No price read'
                          : vq.lines.map((l) => (
                              <span key={l.id} className="block">
                                {formatUnitPrice(l.unit_price)}
                                {l.uom ? ` per ${l.uom.toUpperCase()}` : ''}
                                {l.moq ? `, at least ${formatQty(l.moq)}` : ''}
                                {l.lead_time_days ? `, ${l.lead_time_days} days` : ''}
                                {vr.lines.length > 1 && <span className="text-slate-600"> for {vr.lines.find((r) => r.id === l.vendor_request_line_id)?.description ?? 'a line'}</span>}
                              </span>
                            ))}
                        {vq.valid_until && <span className="block text-slate-600">Valid until {formatDate(vq.valid_until)}</span>}
                        {Number(vq.freight_amount) > 0 && (
                          <span className="block text-slate-600">Plus {formatMoney(vq.freight_amount)} freight, which is not in the cost. Cover it with the markup, or add it to the freight of the quote.</span>
                        )}
                      </span>
                    </span>
                    {canEdit && vq.lines.length > 0 && (
                      <span className="flex items-center gap-2">
                        <label className="flex items-center gap-2">
                          Add
                          <input
                            aria-label="Markup in percent"
                            inputMode="decimal"
                            value={markupMap[vq.id] ?? '25'}
                            onChange={(e) => setMarkupMap((m) => ({ ...m, [vq.id]: e.target.value }))}
                            className="field w-16 py-1 text-right"
                          />
                          %
                        </label>
                        <button type="button" onClick={() => void applyQuote(vq.id)} className="btn btn-primary">
                          {vq.lines.some((l) => l.selected) ? 'Use again' : 'Use in the quote'}
                        </button>
                      </span>
                    )}
                  </div>
                ))}

                {canEdit && (
                  <div className="mt-3 flex flex-wrap items-end gap-3 border-t border-slate-200 bg-slate-50 px-5 py-4">
                    <label className="min-w-64 flex-1">
                      <span className="label">Their reply</span>
                      <textarea
                        rows={4}
                        placeholder="Paste the whole email here"
                        value={replyMap[vr.id]?.text ?? ''}
                        onChange={(e) => setReplyMap((m) => ({ ...m, [vr.id]: { text: e.target.value, freight: m[vr.id]?.freight ?? '' } }))}
                        className="field py-1.5"
                      />
                    </label>
                    <label className="w-36">
                      <span className="label">Freight, if any ({usualSign()})</span>
                      <input
                        inputMode="decimal"
                        value={replyMap[vr.id]?.freight ?? ''}
                        onChange={(e) => setReplyMap((m) => ({ ...m, [vr.id]: { text: m[vr.id]?.text ?? '', freight: e.target.value } }))}
                        className="field py-1.5"
                      />
                    </label>
                    <button type="button" onClick={() => void parseReply(vr.id)} disabled={!replyMap[vr.id]?.text.trim()} className="btn btn-primary">
                      Read the reply
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          )}
        </Listed>
        </div>

        <SectionCard title="Suppliers">
          {!vendors?.items.length ? (
            <p className="text-slate-600">{vendors ? 'None yet. Add one to ask it for a price.' : vendorsFailed ? 'The suppliers could not be loaded. Reload the page to try again.' : 'Loading…'}</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {vendors.items.map((v) => (
                <li key={v.id} className="py-2">
                  <span className="block font-medium">{v.name}</span>
                  <span className="block break-all text-xs text-slate-600">{[v.erp_vendor_id, ...v.emails].join(', ')}</span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      <Modal open={adding} onClose={() => setAdding(false)} title="Add a supplier">
        <form onSubmit={createVendor} className="space-y-4">
          <label className="block">
            <span className="label">Company name</span>
            <input required value={vendorNameDraft} onChange={(e) => setVendorName(e.target.value)} className="field" />
          </label>
          <label className="block">
            <span className="label">Supplier number in your ERP</span>
            <input required placeholder="V-200" value={vendorCode} onChange={(e) => setVendorCode(e.target.value)} className="field" />
          </label>
          <label className="block">
            <span className="label">Email for price requests (optional)</span>
            <input type="email" placeholder="sales@supplier.com" value={vendorEmail} onChange={(e) => setVendorEmail(e.target.value)} className="field" />
          </label>
          <button type="submit" className="btn btn-primary">
            Add supplier
          </button>
        </form>
      </Modal>
    </div>
  );
}
