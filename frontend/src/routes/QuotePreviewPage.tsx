import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Copy, Download, FilePlus2, FileText, Link2, Send, UploadCloud, XCircle } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';
import { useAuth } from '../lib/auth';

export function QuotePreviewPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { session } = useAuth();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [buyerLinkUrl, setBuyerLinkUrl] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['quote', id],
    queryFn: () =>
      apiFetch<{
        quotation: {
          id: string;
          rfq_id: string | null;
          quote_number: string;
          current_version: number;
          status: string;
          outcome: string | null;
        };
        version: {
          id: string;
          version: number;
          status: string;
          subtotal: string;
          freight_amount: string;
          total: string;
          header: Record<string, string | null>;
          lines: Array<{
            id: string;
            line_no: number;
            sku_snapshot: string | null;
            description_snapshot: string | null;
            qty: string;
            uom: string;
            unit_price: string;
            extended_price: string;
          }>;
        };
      }>(`/v1/quotes/${id}`),
  });

  const { data: writesData } = useQuery({
    queryKey: ['quote-writes', id],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; target_doc_type: string; status: string; erp_reference: string | null }> }>(
        `/v1/quotes/${id}/writes`,
      ),
  });

  const handleRenderPdf = async () => {
    const res = await apiFetch<{ url: string }>(`/v1/quotes/${id}/render`, { method: 'POST' });
    setPdfUrl(res.url);
    return res.url;
  };

  const handleCopyReply = async () => {
    try {
      const reply = await apiFetch<{ text: string; html: string }>(`/v1/quotes/${id}/reply-text`);
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([reply.text], { type: 'text/plain' }),
            'text/html': new Blob([reply.html], { type: 'text/html' }),
          }),
        ]);
      } catch {
        await navigator.clipboard.writeText(reply.text);
      }
      notify('success', 'Customer reply copied to clipboard');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to copy reply');
    }
  };

  const handleDownloadPdf = async () => {
    try {
      const url = pdfUrl ?? (await handleRenderPdf());
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'PDF render failed');
    }
  };

  const handleMarkSent = async () => {
    try {
      await apiFetch(`/v1/quotes/${id}/mark-sent`, { method: 'POST' });
      notify('success', 'Quote marked sent and follow-up cadence scheduled');
      void qc.invalidateQueries({ queryKey: ['quote', id] });
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to mark sent');
    }
  };

  const handleOutcome = async (outcome: 'won' | 'lost') => {
    try {
      await apiFetch(`/v1/quotes/${id}/outcome`, {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      notify('success', `Quote marked ${outcome}`);
      void qc.invalidateQueries({ queryKey: ['quote', id] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to set outcome');
    }
  };

  const handleWriteToErp = async () => {
    try {
      const res = await apiFetch<{ status: string; erp_reference?: string }>(`/v1/quotes/${id}/write`, {
        method: 'POST',
        body: JSON.stringify({ docType: 'ESTIMATE' }),
      });
      notify('success', `ERP Estimate: ${res.status}${res.erp_reference ? ` (${res.erp_reference})` : ''}`);
      void qc.invalidateQueries({ queryKey: ['quote-writes', id] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'ERP write-back failed');
    }
  };

  const handleCreateBuyerLink = async () => {
    try {
      const res = await apiFetch<{ token: string }>(`/v1/quotes/${id}/buyer-link`, { method: 'POST' });
      const fullUrl = `${window.location.origin}/q/${res.token}`;
      setBuyerLinkUrl(fullUrl);
      try {
        await navigator.clipboard.writeText(fullUrl);
      } catch {
        // Optional in headless contexts
      }
      notify('success', 'Buyer link generated and copied');
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to generate buyer link');
    }
  };

  const handleNewVersion = async () => {
    try {
      await apiFetch(`/v1/quotes/${id}/new-version`, { method: 'POST' });
      notify('success', 'Created new editable revision');
      if (data?.quotation.rfq_id) navigate(`/rfq/${data.quotation.rfq_id}`);
      else void qc.invalidateQueries({ queryKey: ['quote', id] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'Failed to create new version');
    }
  };

  if (isLoading || !data) {
    return <div className="p-8 text-xs text-slate-500">Loading quote preview...</div>;
  }

  const emlEnabled = Boolean(session?.settings?.featureFlags?.eml_draft);
  const canSendOrWrite = data.version.status === 'approved' || data.version.status === 'sent';

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/90 bg-white px-5 py-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
        <div className="flex items-center gap-3">
          {data.quotation.rfq_id && (
            <Link
              to={`/rfq/${data.quotation.rfq_id}`}
              className="flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Workbench
            </Link>
          )}
          <div>
            <div className="flex items-center gap-2">
              <h1 className="font-mono text-base font-bold text-slate-900">
                {data.quotation.quote_number} (v{data.version.version})
              </h1>
              <StatusBadge value={data.version.status} />
              {data.quotation.outcome && <StatusBadge value={data.quotation.outcome} />}
            </div>
            <div className="text-xs text-slate-500">Client-ready quotation sheet &amp; distribution actions</div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopyReply()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Copy className="h-3.5 w-3.5" /> Copy Reply
          </button>
          <button
            type="button"
            onClick={() => void handleDownloadPdf()}
            className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" /> Download PDF
          </button>
          {emlEnabled && (
            <a
              href={`/v1/quotes/${id}/eml`}
              className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <FileText className="h-3.5 w-3.5" /> .eml Draft
            </a>
          )}
          {data.version.status === 'approved' && (
            <button
              type="button"
              onClick={() => void handleMarkSent()}
              className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
            >
              <Send className="h-3.5 w-3.5" /> Mark Sent
            </button>
          )}
          {canSendOrWrite && (
            <>
              <button
                type="button"
                onClick={() => void handleCreateBuyerLink()}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Link2 className="h-3.5 w-3.5" /> Share Link
              </button>
              <button
                type="button"
                onClick={() => void handleWriteToErp()}
                className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                <UploadCloud className="h-3.5 w-3.5" /> Write to ERP
              </button>
              <button
                type="button"
                onClick={() => void handleNewVersion()}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <FilePlus2 className="h-3.5 w-3.5" /> New Version
              </button>
            </>
          )}
          {data.version.status === 'sent' && !data.quotation.outcome && (
            <>
              <button
                type="button"
                onClick={() => void handleOutcome('won')}
                className="flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> Won
              </button>
              <button
                type="button"
                onClick={() => void handleOutcome('lost')}
                className="flex items-center gap-1 rounded-lg bg-slate-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                <XCircle className="h-3.5 w-3.5" /> Lost
              </button>
            </>
          )}
        </div>
      </div>

      {buyerLinkUrl && (
        <div className="flex items-center justify-between rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-900">
          <div>
            <span className="font-semibold">Public Buyer Link (14 days):</span>{' '}
            <a href={buyerLinkUrl} className="font-mono underline break-all">
              {buyerLinkUrl}
            </a>
          </div>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(buyerLinkUrl);
              notify('success', 'Buyer URL copied');
            }}
            className="rounded-lg bg-white px-2.5 py-1 font-medium text-blue-700 shadow-xs"
          >
            Copy URL
          </button>
        </div>
      )}

      {Boolean(writesData?.items.length) && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs">
          <span className="font-semibold text-slate-700">ERP Writebacks:</span>
          {writesData?.items.map((w) => (
            <span key={w.id} className="inline-flex items-center gap-1.5 font-mono">
              <span>{w.target_doc_type}</span>
              <StatusBadge value={w.status} />
              {w.erp_reference && <span className="text-slate-500">({w.erp_reference})</span>}
            </span>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-slate-200/90 bg-white p-7 shadow-sm">
        <div className="flex flex-wrap justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">Prepared For</div>
            <div className="mt-1 text-base font-bold text-slate-900">
              {data.version.header.customerName ?? 'Customer TBD'}
            </div>
            <div className="mt-0.5 text-xs text-slate-500">
              Ship To: {data.version.header.shipTo ?? 'TBD'}
            </div>
          </div>
          <div className="text-right text-xs space-y-1">
            <div>
              <span className="text-slate-400">Valid Until:</span>{' '}
              <span className="font-medium text-slate-900 tabular-nums">{data.version.header.validUntil ?? '—'}</span>
            </div>
            <div>
              <span className="text-slate-400">Terms:</span>{' '}
              <span className="font-medium text-slate-900">{data.version.header.terms ?? 'Net 30'}</span>
            </div>
          </div>
        </div>

        <table className="mt-5 w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
            <tr>
              <th className="px-3 py-2.5">#</th>
              <th className="px-3 py-2.5">SKU</th>
              <th className="px-3 py-2.5">Description</th>
              <th className="px-3 py-2.5 text-right">Qty</th>
              <th className="px-3 py-2.5">UOM</th>
              <th className="px-3 py-2.5 text-right">Unit Price</th>
              <th className="px-3 py-2.5 text-right">Extended</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.version.lines.map((l) => (
              <tr key={l.id}>
                <td className="px-3 py-2.5 font-mono text-slate-500">{l.line_no}</td>
                <td className="px-3 py-2.5 font-mono font-semibold text-slate-900">{l.sku_snapshot ?? '—'}</td>
                <td className="px-3 py-2.5 text-slate-700">{l.description_snapshot}</td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">{l.qty}</td>
                <td className="px-3 py-2.5">{l.uom}</td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">{formatMoney(l.unit_price)}</td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900">
                  {formatMoney(l.extended_price)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="mt-6 flex justify-end border-t border-slate-200 pt-4">
          <div className="w-64 space-y-1.5 text-xs tabular-nums">
            <div className="flex justify-between text-slate-600">
              <span>Subtotal</span>
              <span className="font-mono">{formatMoney(data.version.subtotal)}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>Freight</span>
              <span className="font-mono">{formatMoney(data.version.freight_amount)}</span>
            </div>
            <div className="flex justify-between border-t border-slate-200 pt-2 text-sm font-bold text-slate-900">
              <span>Total</span>
              <span className="font-mono">{formatMoney(data.version.total)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
