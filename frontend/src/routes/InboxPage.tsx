import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileUp, Inbox } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { type InboxItem, RequestRow } from '../components/RequestRow';
import { useAuth } from '../lib/auth';
import { useTeam } from '../lib/team';
import { UnreadMail } from '../components/UnreadMail';
import { EmptyState, PageHeader, useToast } from '../components/ui';

const TABS = [
  { id: 'to_review', label: 'To review' },
  { id: 'awaiting_approval', label: 'With a manager' },
  { id: 'needs_buyer', label: 'Waiting on buyer' },
  { id: 'sent', label: 'Sent' },
  { id: 'failed', label: 'Could not read' },
  { id: 'duplicates', label: 'Duplicates' },
] as const;

export function InboxPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const { session, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'to_review';
  const [mine, setMine] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const { data: team } = useTeam();
  const setTab = (next: string) => {
    setPicked([]);
    setParams(next === 'to_review' ? {} : { tab: next }, { replace: true });
  };
  const [search, setSearch] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadSubject, setUploadSubject] = useState('');
  const [uploadBody, setUploadBody] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['rfqs', tab, search, mine],
    queryFn: () =>
      apiFetch<{ items: InboxItem[] }>(
        `/v1/rfqs?tab=${encodeURIComponent(tab)}&search=${encodeURIComponent(search)}&mine=${mine}`,
      ),
  });

  const items = data?.items ?? [];
  const canAssign = can('quote:edit');
  const selected = picked.filter((id) => items.some((r) => r.id === id));

  const assign = async (ownerUserId: string | null) => {
    try {
      await apiFetch('/v1/rfqs/assign', { method: 'POST', body: JSON.stringify({ ids: selected, ownerUserId }) });
      notify('success', selected.length === 1 ? 'Request assigned' : `${selected.length} requests assigned`);
      setPicked([]);
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The requests were not assigned. Try again.');
    }
  };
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

        {tab === 'to_review' && !search && (
          <div className="mt-4 empty:hidden">
            <UnreadMail />
          </div>
        )}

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
                mine ? (
                  <button type="button" onClick={() => setMine(false)} className="btn">
                    Show everyone's
                  </button>
                ) : tab === 'to_review' && !search ? (
                  <button type="button" onClick={() => setUploadOpen(true)} className="btn">
                    Add a request
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            <div className="mt-3 flex min-h-9 flex-wrap items-center gap-3 text-sm">
              {canAssign && (
                <label className="flex items-center gap-2 pl-4">
                  <input
                    type="checkbox"
                    checked={selected.length === items.length}
                    onChange={(e) => setPicked(e.target.checked ? items.map((r) => r.id) : [])}
                  />
                  {selected.length ? `${selected.length} selected` : 'Select all'}
                </label>
              )}
              {selected.length > 0 && (
                <>
                  <button type="button" className="btn" onClick={() => void assign(session!.user.id)}>
                    Take {selected.length === 1 ? 'it' : 'them'}
                  </button>
                  <select
                    aria-label="Give to"
                    className="field w-auto py-1.5"
                    value=""
                    onChange={(e) => void assign(e.target.value === 'none' ? null : e.target.value)}
                  >
                    <option value="" disabled>
                      Give to…
                    </option>
                    {team?.items.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                    <option value="none">Nobody</option>
                  </select>
                </>
              )}
              <label className="ml-auto flex items-center gap-2">
                <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
                Only mine
              </label>
            </div>
            <ul className="mt-2 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
              {items.map((row) => (
                <li key={row.id} className="flex items-stretch">
                  {canAssign && (
                    <label className="flex items-center pl-4 pr-2">
                      <input
                        type="checkbox"
                        aria-label={`Select ${row.subject || 'request'}`}
                        checked={selected.includes(row.id)}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, row.id] : p.filter((id) => id !== row.id)))}
                      />
                    </label>
                  )}
                  <RequestRow row={row} />
                </li>
              ))}
            </ul>
          </>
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
