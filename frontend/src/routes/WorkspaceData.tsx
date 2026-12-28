import React, { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { formatDateTime } from '../lib/format';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';

interface ExportState {
  exportId: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  downloadUrl?: string | null;
  expiresAt?: string | null;
}

const messageOf = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/** Taking the data along, and removing it. */
export function WorkspaceData() {
  const { session, can, refetch } = useAuth();
  const { notify } = useToast();
  const [started, setStarted] = useState<string | null>(null);
  const { data: before } = useQuery({ queryKey: ['export', 'latest'], queryFn: () => apiFetch<{ latest: ExportState | null }>('/v1/exports'), enabled: can('admin:export') });
  // An export whose time is over is of no use, so it is not shown.
  const exportId = started ?? (before?.latest && (before.latest.status !== 'completed' || before.latest.downloadUrl) ? before.latest.exportId : null);
  const [asking, setAsking] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const start = useMutation({
    mutationFn: () => apiFetch<ExportState>('/v1/exports', { method: 'POST' }),
    onSuccess: (res) => setStarted(res.exportId),
    onError: (err) => notify('error', messageOf(err, 'The export was not started. Try again.')),
  });
  const { data: exported } = useQuery({
    queryKey: ['export', exportId],
    queryFn: () => apiFetch<ExportState>(`/v1/exports/${exportId}`),
    enabled: exportId !== null,
    refetchInterval: (q) => (['completed', 'failed'].includes(q.state.data?.status ?? '') ? false : 2_000),
  });
  const working = start.isPending || (exportId !== null && !['completed', 'failed'].includes(exported?.status ?? ''));

  const remove = useMutation({
    mutationFn: () => apiFetch('/v1/workspace/deletion', { method: 'POST', body: JSON.stringify({ name, password }) }),
    onSuccess: async () => {
      closeDialog();
      await refetch();
    },
    onError: (err) => setError(messageOf(err, 'Nothing was deleted. Check your connection and try again.')),
  });
  const closeDialog = () => {
    setAsking(false);
    setName('');
    setPassword('');
    setError(null);
  };

  return (
    <>
      {can('admin:export') && (
        <SectionCard
          title="Data export"
          subtitle="Every record as a CSV file, with the original emails, attachments and quote PDFs, in one ZIP file."
        >
          <div className="flex flex-wrap items-center gap-4 text-sm" aria-live="polite">
            <button type="button" disabled={working} onClick={() => start.mutate()} className="btn btn-primary">
              {working ? 'Collecting your data…' : 'Prepare export'}
            </button>
            {working && <span className="text-slate-600">This can take a few minutes. It goes on if you leave this page.</span>}
            {exported?.status === 'completed' && exported.downloadUrl && (
              <a href={exported.downloadUrl} className="font-semibold text-blue-700 underline">
                Download ZIP (until {formatDateTime(exported.expiresAt!)})
              </a>
            )}
            {exported?.status === 'failed' && <span className="text-red-700">The download could not be made. Try again.</span>}
          </div>
        </SectionCard>
      )}

      {can('admin:delete_workspace') && !session?.workspace.deleteAfter && (
        <SectionCard title="Delete this workspace" subtitle="Removes every request, quote, customer and person. Your ERP is not touched.">
          <button type="button" onClick={() => setAsking(true)} className="btn border-red-300 text-red-700 hover:border-red-500">
            Delete workspace…
          </button>
        </SectionCard>
      )}

      <Modal open={asking} onClose={closeDialog} title={`Delete ${session?.workspace.name ?? 'this workspace'}?`}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            remove.mutate();
          }}
          className="space-y-4 text-sm"
        >
          <p className="text-slate-700">
            You have 7 days to change your mind. After that all data is removed and cannot be brought back. Download your data first if you
            need it.
          </p>
          {error && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800">
              {error}
            </div>
          )}
          <div>
            <label className="label" htmlFor="delete-name">
              Type the workspace name: {session?.workspace.name}
            </label>
            <input id="delete-name" required autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} className="field" />
          </div>
          <div>
            <label className="label" htmlFor="delete-password">
              Your password
            </label>
            <input
              id="delete-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="field"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeDialog} className="btn">
              Keep workspace
            </button>
            <button
              type="submit"
              disabled={remove.isPending || name.trim() !== session?.workspace.name.trim()}
              className="btn border-red-700 bg-red-700 font-semibold text-white hover:border-red-800 hover:bg-red-800"
            >
              Delete in 7 days
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}

/** Shown to everyone on every page while a deletion is waiting. */
export function DeletionNotice() {
  const { session, can, refetch } = useAuth();
  const { notify } = useToast();
  const cancel = useMutation({
    mutationFn: () => apiFetch('/v1/workspace/deletion', { method: 'DELETE' }),
    onSuccess: async () => {
      await refetch();
      notify('success', 'The workspace stays');
    },
    onError: (err) => notify('error', messageOf(err, 'The deletion was not cancelled. Try again.')),
  });
  if (!session?.workspace.deleteAfter) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 bg-red-700 px-4 py-2.5 text-sm text-white">
      <span className="flex-1">
        This workspace and all its data will be deleted on {formatDateTime(session.workspace.deleteAfter)}.
      </span>
      {can('admin:delete_workspace') ? (
        <button type="button" disabled={cancel.isPending} onClick={() => cancel.mutate()} className="btn border-white">
          Keep workspace
        </button>
      ) : (
        <span>An admin can stop this.</span>
      )}
    </div>
  );
}
