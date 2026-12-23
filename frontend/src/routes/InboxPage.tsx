import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, AlertTriangle, FileUp, Inbox, Search, Upload } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { EmptyState, PageHeader, StatCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney, formatRelativeAge } from '../lib/format';

interface InboxItem {
  id: string;
  receivedAt: string;
  customerName: string | null;
  subject: string | null;
  senderAddress: string;
  channel?: string;
  intent: string;
  status: string;
  lineCount: number;
  quotationId: string | null;
  quoteNumber: string | null;
  quoteStatus: string | null;
  total: string | null;
  criticalCount: number;
  warningCount: number;
}

const TABS = [
  { id: 'to_review', label: 'To Review' },
  { id: 'awaiting_approval', label: 'Awaiting Approval' },
  { id: 'needs_buyer', label: 'Needs Buyer' },
  { id: 'sent', label: 'Sent' },
  { id: 'failed', label: 'Failed' },
  { id: 'duplicates', label: 'Duplicates' },
] as const;

export function InboxPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [tab, setTab] = useState<string>('to_review');
  const [search, setSearch] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadSubject, setUploadSubject] = useState('');
  const [uploadBody, setUploadBody] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['rfqs', tab, search],
    queryFn: () =>
      apiFetch<{ items: InboxItem[] }>(
        `/v1/rfqs?tab=${encodeURIComponent(tab)}&search=${encodeURIComponent(search)}`,
      ),
  });

  const items = data?.items ?? [];
  const totalValue = items.reduce((acc, r) => acc + Number(r.total ?? 0), 0);
  const criticalTotal = items.reduce((acc, r) => acc + r.criticalCount, 0);
  const unknownCustCount = items.filter((r) => !r.customerName).length;

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadFile) return;
    setUploading(true);
    try {
      const init = await apiFetch<{
        uploadId: string;
        uploads: Array<{ attachmentId: string; filename: string; storageKey: string; putUrl: string }>;
      }>('/v1/rfqs/upload', {
        method: 'POST',
        body: JSON.stringify({
          files: [
            {
              filename: uploadFile.name,
              mimeType: uploadFile.type || 'application/octet-stream',
              sizeBytes: uploadFile.size,
            },
          ],
        }),
      });
      const target = init.uploads[0]!;
      const putRes = await fetch(target.putUrl, {
        method: 'PUT',
        body: uploadFile,
        headers: { 'Content-Type': uploadFile.type || 'application/octet-stream' },
      });
      if (!putRes.ok) throw new Error(`Upload failed (${putRes.status})`);

      const completed = await apiFetch<{ rfqIds?: string[] }>(`/v1/rfqs/upload/${init.uploadId}/complete`, {
        method: 'POST',
        body: JSON.stringify({
          subject: uploadSubject || uploadFile.name,
          bodyText: uploadBody,
          files: [
            {
              attachmentId: target.attachmentId,
              filename: uploadFile.name,
              mimeType: uploadFile.type || 'application/octet-stream',
              sizeBytes: uploadFile.size,
              storageKey: target.storageKey,
            },
          ],
        }),
      });
      setUploadOpen(false);
      setUploadFile(null);
      setUploadSubject('');
      setUploadBody('');
      notify('success', 'RFQ uploaded and queued for AI parsing');
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      if (completed.rfqIds?.[0]) {
        navigate(`/rfq/${completed.rfqIds[0]}`);
      }
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'Failed to upload RFQ');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Requests & Quotes Inbox"
        subtitle="Real-time triage queue of inbound emails, spreadsheets, PDFs, and purchase orders"
        actions={
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="search"
                aria-label="Search RFQs"
                placeholder="Search subject or sender..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-60 rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs focus:border-blue-500 focus:bg-white focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setUploadOpen(true)}
              className="flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-blue-700"
            >
              <Upload className="h-3.5 w-3.5" /> Upload RFQ
            </button>
          </>
        }
      />

      <div className="space-y-4 p-6">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard label="View Count" value={items.length} hint="Matching active filter" tone="accent" />
          <StatCard label="View Value" value={formatMoney(totalValue.toFixed(2))} hint="Drafted & active quotes" />
          <StatCard
            label="Critical Exceptions"
            value={criticalTotal}
            hint="Margin / low-confidence alerts"
            tone={criticalTotal > 0 ? 'warning' : 'success'}
          />
          <StatCard label="Unmatched Buyers" value={unknownCustCount} hint="Require customer selection" />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 pb-2" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === t.id
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-200/60 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {isLoading ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs text-slate-400">
            Loading requests...
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Inbox}
            title="No requests in this queue"
            description="Upload a spreadsheet, PDF, or scan — or redirect buyer emails to your tenant intake address."
            action={
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
              >
                Upload Sample RFQ
              </button>
            }
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Age</th>
                  <th className="px-4 py-2.5">Quote #</th>
                  <th className="px-4 py-2.5">Customer</th>
                  <th className="px-4 py-2.5">Request / Sender</th>
                  <th className="px-4 py-2.5">Intent</th>
                  <th className="px-4 py-2.5 text-right">Lines</th>
                  <th className="px-4 py-2.5 text-right">Value</th>
                  <th className="px-4 py-2.5">Exceptions</th>
                  <th className="px-4 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((row) => (
                  <tr
                    key={row.id}
                    onClick={() => navigate(`/rfq/${row.id}`)}
                    className="cursor-pointer transition-colors hover:bg-blue-50/40"
                  >
                    <td className="whitespace-nowrap px-4 py-3 text-slate-500 tabular-nums">
                      {formatRelativeAge(row.receivedAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold text-slate-900">
                      <Link
                        to={`/rfq/${row.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="hover:text-blue-600 hover:underline"
                      >
                        {row.quoteNumber ?? 'Pending'}
                      </Link>
                    </td>
                    <td className="px-4 py-3 font-medium">
                      {row.customerName ? (
                        <span className="text-slate-900">{row.customerName}</span>
                      ) : (
                        <span className="rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700">
                          Unmatched
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="max-w-xs truncate font-medium text-slate-900">
                        {row.subject || '(No subject)'}
                      </div>
                      <div className="text-[11px] text-slate-500">{row.senderAddress}</div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <StatusBadge value={row.intent} />
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-700">
                      {row.lineCount}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-medium tabular-nums text-slate-900">
                      {formatMoney(row.total)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        {row.criticalCount > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-[11px] font-semibold text-red-700 ring-1 ring-inset ring-red-200 tabular-nums">
                            <AlertCircle className="h-3 w-3" /> {row.criticalCount}
                          </span>
                        )}
                        {row.warningCount > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-inset ring-amber-200 tabular-nums">
                            <AlertTriangle className="h-3 w-3" /> {row.warningCount}
                          </span>
                        )}
                        {row.criticalCount === 0 && row.warningCount === 0 && (
                          <span className="text-[11px] text-emerald-700 font-medium">Clean</span>
                        )}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <StatusBadge value={row.quoteStatus ?? row.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Upload RFQ Package"
        subtitle="Supports CSV, Excel (.xlsx/.xls), digital or scanned PDFs, and photos up to 40 MB"
      >
        <form onSubmit={handleUploadSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-700" htmlFor="upload-subject">
              Subject / Reference
            </label>
            <input
              id="upload-subject"
              type="text"
              autoFocus
              value={uploadSubject}
              onChange={(e) => setUploadSubject(e.target.value)}
              placeholder="e.g. Plant 2 Shutdown BOM — Ref 8812"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700" htmlFor="upload-body">
              Buyer Cover Note / Line Items
            </label>
            <textarea
              id="upload-body"
              rows={3}
              value={uploadBody}
              onChange={(e) => setUploadBody(e.target.value)}
              placeholder="Optional ship-to address, due date, or additional items..."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-blue-500 focus:outline-none"
            />
          </div>
          <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/60 p-5 text-center transition-colors hover:border-blue-400 hover:bg-blue-50/30">
            <FileUp className="mb-2 h-6 w-6 text-slate-400" />
            <span className="text-xs font-medium text-slate-700">
              {uploadFile ? uploadFile.name : 'Choose BOM spreadsheet, PDF, or scan'}
            </span>
            <span className="mt-0.5 text-[11px] text-slate-400">
              {uploadFile ? `${Math.round(uploadFile.size / 1024)} KB` : 'Click to browse local file'}
            </span>
            <input
              type="file"
              required
              onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
              className="sr-only"
            />
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setUploadOpen(false)}
              className="rounded-lg border border-slate-300 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={uploading || !uploadFile}
              className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {uploading ? 'Uploading...' : 'Create RFQ'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
