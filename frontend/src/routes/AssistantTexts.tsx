import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { formatDate } from '../lib/format';

/** The company's own rules in writing, for the assistant to answer from. */
export function AssistantTexts() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const { data } = useQuery({
    queryKey: ['assistant', 'documents'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; title: string; created_at: string }> }>('/v1/assistant/documents'),
  });
  const run = async (what: () => Promise<unknown>, done: string, failed: string) => {
    setBusy(true);
    try {
      await what();
      notify('success', done);
      await qc.invalidateQueries({ queryKey: ['assistant', 'documents'] });
      return true;
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : failed);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await run(() => apiFetch('/v1/assistant/documents', { method: 'POST', body: JSON.stringify({ title, content }) }), 'Text added', 'The text was not added. Try again.')) {
      setTitle('');
      setContent('');
    }
  };
  return (
    <SectionCard title="Assistant knowledge" subtitle="Policies such as freight, returns or payment terms. The assistant uses them to answer your team. Buyers never see them.">
      {Boolean(data?.items.length) && (
        <ul className="mb-4 divide-y divide-slate-200">
          {data!.items.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="font-medium">{d.title}</span>
              <span className="flex items-center gap-3 text-sm text-slate-600">
                Added {formatDate(d.created_at)}
                <button type="button" disabled={busy} onClick={() => void run(() => apiFetch(`/v1/assistant/documents/${d.id}`, { method: 'DELETE' }), 'Text removed', 'The text was not removed. Try again.')} aria-label={`Remove ${d.title}`} className="btn">
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={(e) => void add(e)} className="max-w-2xl space-y-3">
        <div>
          <label className="label" htmlFor="text-title">Title</label>
          <input id="text-title" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Returns" className="field" />
        </div>
        <div>
          <label className="label" htmlFor="text-content">Text</label>
          <textarea id="text-content" required maxLength={60000} rows={5} value={content} onChange={(e) => setContent(e.target.value)} className="field" />
        </div>
        <button type="submit" disabled={busy} className="btn btn-primary">Add text</button>
      </form>
    </SectionCard>
  );
}
