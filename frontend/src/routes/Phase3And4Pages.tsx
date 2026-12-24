import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Truck } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { EmptyState, PageHeader, SectionCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';

export function SourcingPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [vendorName, setVendorName] = useState('');
  const [vendorCode, setVendorCode] = useState('');
  const [vendorEmail, setVendorEmail] = useState('');
  const [replyMap, setReplyMap] = useState<Record<string, { text: string; freight: string }>>({});
  const [markupMap, setMarkupMap] = useState<Record<string, string>>({});

  const { data: vendors } = useQuery({
    queryKey: ['vendors'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; erp_vendor_id: string; name: string; emails: string[] }> }>('/v1/vendors'),
  });

  const { data: requests } = useQuery({
    queryKey: ['vendor-requests'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          status: string;
          needed_by: string | null;
          email_subject: string | null;
          email_body: string | null;
          lines: Array<{ id: string; line_ref: string; description: string; qty: string; uom: string }>;
          quotes: Array<{
            id: string;
            status: string;
            freight_amount: string | null;
            lines: Array<{ unit_price: string; lead_time_days: number | null }>;
          }>;
        }>;
      }>('/v1/vendor-requests'),
  });

  const createVendor = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/vendors', {
        method: 'POST',
        body: JSON.stringify({
          erpVendorId: vendorCode,
          name: vendorName,
          emails: vendorEmail ? [vendorEmail] : [],
        }),
      });
      setVendorName('');
      setVendorCode('');
      setVendorEmail('');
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
      await apiFetch(`/v1/vendor-requests/${vrId}/parse-reply`, {
        method: 'POST',
        body: JSON.stringify({
          replyText: entry.text,
          ...(entry.freight.trim() ? { freightAmount: entry.freight.trim() } : {}),
        }),
      });
      notify('success', 'Supplier reply read. Check the prices below.');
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

  return (
    <div className="min-h-full">
      <PageHeader
        title="Supplier quotes"
        subtitle="Ask suppliers for a price, paste in their reply, and use the cost in your quote."
      />

      <div className="mx-auto max-w-6xl space-y-5 p-6">
        <SectionCard title={`Suppliers (${vendors?.items.length ?? 0})`}>
          <form onSubmit={createVendor} className="mb-3 flex flex-wrap gap-2 text-xs">
            <input
              required
              placeholder="ERP ID, such as V-200"
              value={vendorCode}
              onChange={(e) => setVendorCode(e.target.value)}
              className="w-40 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <input
              required
              placeholder="Supplier name"
              value={vendorName}
              onChange={(e) => setVendorName(e.target.value)}
              className="min-w-[200px] flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <input
              type="email"
              placeholder="sales@supplier.com"
              value={vendorEmail}
              onChange={(e) => setVendorEmail(e.target.value)}
              className="w-52 rounded-lg border border-slate-300 px-2.5 py-1.5"
            />
            <button type="submit" className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
              Add Supplier
            </button>
          </form>
          <div className="flex flex-wrap gap-2 text-xs">
            {vendors?.items.map((v) => (
              <span key={v.id} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-slate-700">
                <strong>{v.erp_vendor_id}</strong> · {v.name}
              </span>
            ))}
          </div>
        </SectionCard>

        {!requests?.items.length ? (
          <EmptyState
            icon={Truck}
            title="No supplier requests yet"
            description="Open a request and choose “Ask a supplier” on a line."
          />
        ) : (
          <div className="space-y-4 text-xs">
            {requests.items.map((vr) => (
              <div
                key={vr.id}
                className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono font-semibold text-slate-900">Request {vr.id.slice(0, 8)}</span>
                    <StatusBadge value={vr.status} />
                  </div>
                  {vr.email_body && (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(`${vr.email_subject ?? ''}\n\n${vr.email_body ?? ''}`);
                        notify('success', 'Email copied');
                      }}
                      className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="h-3 w-3" /> Copy Outbound RFQ Email
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                    <div className="font-semibold text-slate-700">Requested Lines</div>
                    {vr.lines.map((l) => (
                      <div key={l.id} className="flex justify-between font-mono text-xs text-slate-600">
                        <span>{l.line_ref} · {l.description}</span>
                        <span>{l.qty} {l.uom}</span>
                      </div>
                    ))}
                  </div>

                  {vr.email_body && (
                    <div className="rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                      <div className="font-semibold text-slate-700">{vr.email_subject}</div>
                      <pre className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap font-sans text-xs text-slate-600">
                        {vr.email_body}
                      </pre>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <input
                    placeholder="Paste supplier email reply (e.g. 'VR-123 at $4.25 EA, 5 days lead time')"
                    value={replyMap[vr.id]?.text ?? ''}
                    onChange={(e) =>
                      setReplyMap((m) => ({
                        ...m,
                        [vr.id]: { text: e.target.value, freight: m[vr.id]?.freight ?? '' },
                      }))
                    }
                    className="min-w-[260px] flex-1 rounded-lg border border-slate-300 px-3 py-1.5"
                  />
                  <input
                    placeholder="Freight ($)"
                    value={replyMap[vr.id]?.freight ?? ''}
                    onChange={(e) =>
                      setReplyMap((m) => ({
                        ...m,
                        [vr.id]: { text: m[vr.id]?.text ?? '', freight: e.target.value },
                      }))
                    }
                    className="w-28 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => void parseReply(vr.id)}
                    className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700"
                  >
                    Parse Reply
                  </button>
                </div>

                {vr.quotes.map((vq) => (
                  <div
                    key={vq.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"
                  >
                    <div className="flex items-center gap-2">
                      <StatusBadge value={vq.status} />
                      <span className="font-mono text-slate-700">
                        Unit Cost(s): {vq.lines.map((l) => `${formatMoney(l.unit_price)}${l.lead_time_days ? ` (${l.lead_time_days}d)` : ''}`).join(', ')}
                      </span>
                    </div>
                    {vq.status !== 'applied' && (
                      <div className="flex items-center gap-2">
                        <span className="text-slate-500">Markup %</span>
                        <input
                          value={markupMap[vq.id] ?? '25'}
                          onChange={(e) => setMarkupMap((m) => ({ ...m, [vq.id]: e.target.value }))}
                          className="w-16 rounded border border-slate-300 bg-white px-2 py-1 text-right font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => void applyQuote(vq.id)}
                          className="rounded-lg bg-emerald-600 px-3 py-1 font-semibold text-white hover:bg-emerald-700"
                        >
                          Apply to Buyer Quote
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
