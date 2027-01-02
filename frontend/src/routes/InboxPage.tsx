import React, { lazy, Suspense, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileUp, Inbox } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { type InboxItem, RequestRow } from '../components/RequestRow';
import { useAuth } from '../lib/auth';
import { useList } from '../lib/list';
import { useTeam } from '../lib/team';
import { UnreadMail } from '../components/UnreadMail';
import { EmptyState, Listed, PageHeader, SearchField, Tabs, useToast } from '../components/ui';

const ApprovalList = lazy(async () => ({ default: (await import('./ApprovalList')).ApprovalList }));
const FollowupList = lazy(async () => ({ default: (await import('./FollowupList')).FollowupList }));

const TABS = [
  { id: 'to_review', label: 'To review' },
  { id: 'awaiting_approval', label: 'With a manager' },
  { id: 'needs_buyer', label: 'Awaiting buyer' },
  { id: 'sent', label: 'Sent' },
  { id: 'followups', label: 'Follow-ups' },
  { id: 'closed', label: 'Closed' },
] as const;
type Tab = (typeof TABS)[number]['id'];

export function InboxPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const { session, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab: Tab = TABS.find((t) => t.id === asked)?.id ?? 'to_review';
  const approves = can('quote:approve_exceptions');
  const [mine, setMine] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const { data: team } = useTeam();
  const setTab = (next: Tab) => {
    setPicked([]);
    setParams(next === 'to_review' ? {} : { tab: next }, { replace: true });
  };
  const [search, setSearch] = useState('');
  const [uploadOpen, setUploadOpen] = useState(params.has('add') && can('quote:edit'));
  const [uploadSubject, setUploadSubject] = useState('');
  const [uploadBody, setUploadBody] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const list = useList<InboxItem>(['rfqs', tab, search, mine], `/v1/rfqs?tab=${encodeURIComponent(tab)}&search=${encodeURIComponent(search)}&mine=${mine}`);

  const items = list.items ?? [];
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
    setUploading(true);
    try {
      let uploadId: string = crypto.randomUUID();
      const files: Array<Record<string, string | number>> = [];
      if (uploadFile) {
        const file = { filename: uploadFile.name, mimeType: uploadFile.type || 'application/octet-stream', sizeBytes: uploadFile.size };
        const init = await apiFetch<{ uploadId: string; uploads: Array<{ attachmentId: string; storageKey: string; putUrl: string }> }>('/v1/rfqs/upload', {
          method: 'POST',
          body: JSON.stringify({ files: [file] }),
        });
        const target = init.uploads[0]!;
        const putRes = await fetch(target.putUrl, { method: 'PUT', body: uploadFile, headers: { 'Content-Type': file.mimeType } });
        if (!putRes.ok) throw new Error(`Upload failed (${putRes.status})`);
        uploadId = init.uploadId;
        files.push({ ...file, attachmentId: target.attachmentId, storageKey: target.storageKey });
      }
      const add = () =>
        apiFetch<{ rfqIds: string[] }>(`/v1/rfqs/upload/${uploadId}/complete`, {
          method: 'POST',
          body: JSON.stringify({ subject: uploadSubject || uploadFile?.name, bodyText: uploadBody, files }),
        });
      let { rfqIds } = await add();
      // The request exists once the email has been read. Asking again adds nothing and says when that is.
      for (let tries = 0; !rfqIds[0] && tries < 15; tries++) {
        await new Promise((r) => setTimeout(r, 1000));
        ({ rfqIds } = await add());
      }
      setUploadOpen(false);
      setUploadFile(null);
      setUploadSubject('');
      setUploadBody('');
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      void qc.invalidateQueries({ queryKey: ['setup'] });
      if (rfqIds[0]) navigate(`/rfq/${rfqIds[0]}`);
      else notify('success', 'Added. It takes longer than usual to read. It appears here when the quote is ready.');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The request was not added. Try again.');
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
            {tab !== 'followups' && <SearchField label="Search requests" placeholder="Subject, sender or quote number" value={search} onChange={setSearch} />}
            {canAssign && (
              <button type="button" onClick={() => setUploadOpen(true)} className="btn btn-primary">
                Add a request
              </button>
            )}
          </>
        }
      />

      <div className="page">
        <Tabs label="Requests" items={TABS.map((t) => (t.id === 'awaiting_approval' && approves ? { ...t, label: 'To approve' } : t))} value={tab} onChange={setTab} />

        {tab === 'to_review' && !search && (
          <div className="mt-4 empty:hidden">
            <UnreadMail />
          </div>
        )}

        <div className="mt-4">
        {tab === 'followups' ? (
          <Suspense fallback={null}>
            <FollowupList />
          </Suspense>
        ) : tab === 'awaiting_approval' && approves && !search ? (
          <Suspense fallback={null}>
            <ApprovalList />
          </Suspense>
        ) : (
        <Listed
          list={list}
          what="requests"
          empty={
            <EmptyState
              icon={Inbox}
              title={search ? `Nothing matches “${search}”` : tab === 'to_review' ? 'Nothing to review' : 'Nothing here'}
              description={
                tab === 'to_review' && !search
                  ? 'New buyer emails show up here with a quote already drafted.' + (canAssign ? ' You can also add a spreadsheet, PDF or pasted email yourself.' : '')
                  : undefined
              }
              action={
                mine ? (
                  <button type="button" onClick={() => setMine(false)} className="btn">
                    Show everyone's
                  </button>
                ) : tab === 'to_review' && !search && canAssign ? (
                  <button type="button" onClick={() => setUploadOpen(true)} className="btn">
                    Add a request
                  </button>
                ) : undefined
              }
            />
          }
        >
          {() => (
          <>
            <div className="-mt-1 flex min-h-9 flex-wrap items-center gap-3 text-sm">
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
                    Assign to me
                  </button>
                  <select
                    aria-label="Assign to"
                    className="field w-auto py-1.5"
                    value=""
                    onChange={(e) => void assign(e.target.value === 'none' ? null : e.target.value)}
                  >
                    <option value="" disabled>
                      Assign to…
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
              {canAssign && (
                <label className="ml-auto flex items-center gap-2">
                  <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
                  My requests
                </label>
              )}
            </div>
            <ul className="sheet mt-2 divide-y divide-slate-200">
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
        </Listed>
        )}
        </div>
      </div>

      <Modal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Add a request"
        subtitle="Paste the buyer’s email, add their file, or both. Nothing is sent to the buyer."
      >
        <form onSubmit={handleUploadSubmit} className="space-y-4">
          <div>
            <label className="label" htmlFor="upload-body">
              What the buyer wrote
            </label>
            <p className="mb-1 text-xs text-slate-600">Include the line with their name and address if you have it.</p>
            <textarea id="upload-body" data-focus rows={7} value={uploadBody} onChange={(e) => setUploadBody(e.target.value)} className="field" />
          </div>
          <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-300 bg-slate-50 px-4 py-3 focus-within:outline-2 focus-within:outline-blue-600 hover:border-blue-500">
            <FileUp className="h-5 w-5 shrink-0 text-blue-600" />
            <span>
              <span className="block font-medium">{uploadFile ? uploadFile.name : 'Choose a file'}</span>
              <span className="block text-xs text-slate-600">
                {uploadFile ? `${Math.ceil(uploadFile.size / 1024)} KB` : 'A spreadsheet, PDF, scan or photo, up to 40 MB'}
              </span>
            </span>
            <input type="file" onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)} className="sr-only" />
          </label>
          <div>
            <label className="label" htmlFor="upload-subject">
              Name it (optional)
            </label>
            <input id="upload-subject" value={uploadSubject} onChange={(e) => setUploadSubject(e.target.value)} placeholder="Plant 2 shutdown" className="field" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setUploadOpen(false)} className="btn">
              Cancel
            </button>
            <button type="submit" disabled={uploading || (!uploadFile && !uploadBody.trim())} className="btn btn-primary">
              {uploading ? 'Reading it…' : 'Add request'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
