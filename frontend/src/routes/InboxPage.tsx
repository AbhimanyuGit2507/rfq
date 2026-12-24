import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { FileUp, Inbox } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { HexMark } from '../components/HexMark';
import { EmptyState, PageHeader, StatusBadge, useToast } from '../components/ui';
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
  openLineCount: number;
  reasons: string[];
}

const TABS = [
  { id: 'to_review', label: 'To review' },
  { id: 'awaiting_approval', label: 'With a manager' },
  { id: 'needs_buyer', label: 'Waiting on buyer' },
  { id: 'sent', label: 'Sent' },
  { id: 'failed', label: 'Could not read' },
  { id: 'duplicates', label: 'Duplicates' },
] as const;

/** The next thing to do on a request, in words. */
function nextStep(r: InboxItem): { text: string; state: 'open' | 'manager' | 'settled' } | null {
  if (r.status === 'failed') return { text: 'Could not be read', state: 'manager' };
  if (!r.quotationId) return null;
  const parts = [
    ...(r.customerName ? [] : ['Choose the customer']),
    ...(r.openLineCount > 0 ? [`${r.openLineCount} of ${r.lineCount} lines ${r.openLineCount === 1 ? 'needs' : 'need'} you`] : []),
  ];
  if (parts.length > 0) return { text: parts.join(', '), state: 'open' };
  if (r.criticalCount > 0) return { text: r.reasons[0] ?? 'Needs a manager', state: 'manager' };
  if (r.quoteStatus === 'approved') return { text: 'Approved, ready to send', state: 'settled' };
  return { text: 'Ready to approve', state: 'settled' };
}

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
      notify('success', 'Uploaded. The quote will be ready in a few seconds.');
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      if (completed.rfqIds?.[0]) {
        navigate(`/rfq/${completed.rfqIds[0]}`);
      }
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The file could not be uploaded. Try again.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader
        title="Requests"
        actions={
          <>
            <input
              type="search"
              aria-label="Search requests"
              placeholder="Subject, sender or quote number"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="field w-64 py-1.5"
            />
            <button type="button" onClick={() => setUploadOpen(true)} className="btn btn-primary">
              Add a request
            </button>
          </>
        }
      />

      <div className="px-6 pb-10">
        <div className="flex flex-wrap gap-x-6 border-b border-slate-300" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`-mb-px border-b-2 pb-2 text-sm ${
                tab === t.id ? 'border-blue-600 font-semibold text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {isLoading ? (
          <p className="py-10 text-slate-600">Loading requests…</p>
        ) : items.length === 0 ? (
          <div className="mt-4">
            <EmptyState
              icon={Inbox}
              title={search ? `Nothing matches “${search}”` : tab === 'to_review' ? 'Nothing to review' : 'Nothing here'}
              description={
                tab === 'to_review' && !search
                  ? 'New buyer emails show up here with a quote already drafted. You can also add a spreadsheet, PDF or pasted email yourself.'
                  : undefined
              }
              action={
                tab === 'to_review' && !search ? (
                  <button type="button" onClick={() => setUploadOpen(true)} className="btn">
                    Add a request
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <ul className="mt-4 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
            {items.map((row) => {
              const step = nextStep(row);
              return (
                <li key={row.id}>
                  <Link
                    to={`/rfq/${row.id}`}
                    className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-3 hover:bg-blue-50 md:grid-cols-[1.25rem_minmax(0,1.4fr)_minmax(0,1fr)_7rem_4rem]"
                  >
                    {step ? <HexMark state={step.state} className="h-5 w-5" /> : <span />}
                    <span className="min-w-0">
                      <span className="block truncate font-semibold">{row.subject || 'No subject'}</span>
                      <span className="block truncate text-xs text-slate-600">
                        {row.customerName ?? row.senderAddress}
                        {row.quoteNumber && `, ${row.quoteNumber}`}
                      </span>
                    </span>
                    <span
                      className={`col-start-2 row-start-2 truncate text-sm md:col-start-auto md:row-start-auto ${
                        step?.state === 'open' ? 'font-semibold' : step?.state === 'manager' ? 'text-red-700' : 'text-slate-600'
                      }`}
                    >
                      {step ? step.text : row.intent === 'NEW_RFQ' ? 'Reading…' : <StatusBadge value={row.intent} />}
                    </span>
                    <span className="col-start-3 row-start-1 text-right font-semibold tabular-nums md:col-start-auto md:row-start-auto">
                      {row.quotationId ? formatMoney(row.total) : ''}
                    </span>
                    <span className="col-start-3 row-start-2 text-right text-xs text-slate-500 tabular-nums md:col-start-auto md:row-start-auto">
                      {formatRelativeAge(row.receivedAt)}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Add a request"
        subtitle="A spreadsheet, PDF, scan or photo, up to 40 MB."
      >
        <form onSubmit={handleUploadSubmit} className="space-y-4">
          <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-slate-300 bg-slate-50 p-4 focus-within:outline-2 focus-within:outline-blue-600 hover:border-blue-500">
            <FileUp className="h-6 w-6 shrink-0 text-blue-600" />
            <span>
              <span className="block font-medium">{uploadFile ? uploadFile.name : 'Choose a file'}</span>
              {uploadFile && <span className="block text-xs text-slate-600">{Math.ceil(uploadFile.size / 1024)} KB</span>}
            </span>
            <input type="file" required onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)} className="sr-only" />
          </label>
          <div>
            <label className="label" htmlFor="upload-subject">
              Name it (optional)
            </label>
            <input
              id="upload-subject"
              value={uploadSubject}
              onChange={(e) => setUploadSubject(e.target.value)}
              placeholder="Plant 2 shutdown"
              className="field"
            />
          </div>
          <div>
            <label className="label" htmlFor="upload-body">
              What the buyer wrote (optional)
            </label>
            <textarea id="upload-body" rows={3} value={uploadBody} onChange={(e) => setUploadBody(e.target.value)} className="field" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setUploadOpen(false)} className="btn">
              Cancel
            </button>
            <button type="submit" disabled={uploading || !uploadFile} className="btn btn-primary">
              {uploading ? 'Uploading…' : 'Add request'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
