import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, History, Square, SquarePen, Trash2, X } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';

interface Card {
  id: string;
  status: 'waiting' | 'done' | 'dismissed' | 'undone';
  preview: { title: string; changes: Array<{ what: string; from: string; to: string }>; note?: string; link?: string };
}
interface Message {
  id: string;
  from: 'person' | 'assistant';
  text: string;
  status: 'working' | 'done' | 'failed';
  looked: string[];
  sources: Array<{ label: string; to: string }>;
  unchecked: string[];
  next: string[];
  cards: Card[];
}

const problem = (err: unknown, otherwise: string) => (err instanceof ApiError ? err.message : otherwise);

/** The answer as text: paragraphs, and lines that start with a dash as a list. Nothing in it becomes a link. */
function Words({ text }: { text: string }) {
  const blocks: Array<string | string[]> = [];
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const item = line.match(/^(?:[-•*]|\d{1,2}[.)])\s+(.*)$/)?.[1];
    const last = blocks.at(-1);
    if (!item) blocks.push(line);
    else if (Array.isArray(last)) last.push(item);
    else blocks.push([item]);
  }
  return (
    <div className="space-y-2">
      {blocks.map((b, i) =>
        Array.isArray(b) ? (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {b.map((t, k) => (
              <li key={k}>{t}</li>
            ))}
          </ul>
        ) : (
          <p key={i}>{b}</p>
        ),
      )}
    </div>
  );
}

function ChangeCard({ card, settled }: { card: Card; settled: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { preview, status } = card;
  const settle = async (as: 'done' | 'dismissed' | 'undone') => {
    setBusy(true);
    setError('');
    try {
      await apiFetch(`/v1/assistant/actions/${card.id}`, { method: 'POST', body: JSON.stringify({ as }) });
      settled();
    } catch (err) {
      setError(problem(err, 'Nothing was changed. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label={preview.title} className={`rounded-xl border bg-white p-3.5 ${status === 'waiting' ? 'border-amber-400' : 'border-slate-200'}`}>
      <h3 className="font-semibold">{preview.link ? <Link to={preview.link} className="link">{preview.title}</Link> : preview.title}</h3>
      <dl className="mt-2 space-y-2">
        {preview.changes.map((c) => (
          <div key={c.what}>
            <dt className="text-xs text-slate-600">{c.what}</dt>
            <dd className="break-words">
              <s className="text-slate-500">
                <span className="sr-only">Now: </span>
                {c.from}
              </s>
              <span className="block font-medium">
                <span className="sr-only">Then: </span>
                {c.to}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      {preview.note && <p className="mt-2 text-sm text-slate-600">{preview.note}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2" role="status">
        {status === 'waiting' && (
          <>
            <button type="button" disabled={busy} onClick={() => void settle('done')} className="btn btn-primary">
              Confirm
            </button>
            <button type="button" disabled={busy} onClick={() => void settle('dismissed')} className="btn">
              Leave it as it is
            </button>
          </>
        )}
        {status === 'done' && (
          <>
            <span className="font-medium text-emerald-700">Changed</span>
            <button type="button" disabled={busy} onClick={() => void settle('undone')} className="btn">
              Undo
            </button>
          </>
        )}
        {status === 'dismissed' && <span className="text-slate-600">Left as it was</span>}
        {status === 'undone' && <span className="text-slate-600">Taken back</span>}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </section>
  );
}

function Answer({ m, isLast, ask, settled }: { m: Message; isLast: boolean; ask: (q: string) => void; settled: () => void }) {
  if (m.status === 'working') {
    return (
      <p role="status" className="text-slate-600">
        {m.looked.length ? `Looking at ${m.looked.join(', ')}` : 'Thinking'}
        <span className="animate-pulse">…</span>
      </p>
    );
  }
  return (
    <div className="space-y-3">
      <Words text={m.text} />
      {m.unchecked.length > 0 && (
        <p className="rounded-lg bg-amber-100 px-3 py-2 text-sm text-slate-900">
          Not found in your records: {m.unchecked.join(', ')}. Check before you use {m.unchecked.length === 1 ? 'it' : 'them'}.
        </p>
      )}
      {m.cards.map((c) => (
        <ChangeCard key={c.id} card={c} settled={settled} />
      ))}
      {m.sources.length > 0 && (
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
          <span className="text-slate-600">See</span>
          {m.sources.map((s) => (
            <Link key={s.to} to={s.to} className="link">
              {s.label}
            </Link>
          ))}
        </p>
      )}
      {isLast && m.next.length > 0 && <Questions items={m.next} ask={ask} />}
    </div>
  );
}

function Questions({ items, ask }: { items: string[]; ask: (q: string) => void }) {
  return (
    <ul className="flex flex-col items-start gap-1.5">
      {items.map((q) => (
        <li key={q}>
          <button type="button" onClick={() => ask(q)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-left text-blue-700 hover:border-blue-400 hover:bg-blue-50">
            {q}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Earlier({ open, forget }: { open: (id: string) => void; forget: (id: string) => void }) {
  const { data } = useQuery({
    queryKey: ['assistant', 'conversations'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; title: string | null; updated_at: string }> }>('/v1/assistant/conversations'),
  });
  if (data && data.items.length === 0) return <p className="p-4 text-slate-600">There are no earlier conversations.</p>;
  return (
    <ul className="divide-y divide-slate-200">
      {data?.items.map((c) => (
        <li key={c.id} className="flex items-center gap-1 pr-2 hover:bg-blue-50">
          <button type="button" onClick={() => open(c.id)} className="min-w-0 flex-1 px-4 py-2.5 text-left">
            <span className="block truncate font-medium">{c.title}</span>
            <span className="text-xs text-slate-600">{formatDateTime(c.updated_at)}</span>
          </button>
          <button type="button" onClick={() => forget(c.id)} aria-label={`Delete "${c.title}"`} title="Delete" className="rounded-lg p-2 text-slate-500 hover:text-red-700">
            <Trash2 className="h-4 w-4" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Beside the page on a wide screen, over it on a phone. It stays while the person walks through the pages. */
export function AssistantPanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const { pathname } = useLocation();
  const [id, setId] = useState<string | null>(() => sessionStorage.getItem('assistant'));
  const [showEarlier, setShowEarlier] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const { data, error: failure } = useQuery({
    queryKey: ['assistant', 'conversation', id],
    queryFn: () => apiFetch<{ messages: Message[] }>(`/v1/assistant/conversations/${id}`),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: (q) => (q.state.data?.messages.at(-1)?.status === 'working' ? 1_000 : false),
  });
  const messages = (id && data?.messages) || [];
  const last = messages.at(-1);
  const isWorking = sending || last?.status === 'working';

  const goTo = (to: string | null) => {
    setId(to);
    setShowEarlier(false);
    setError('');
    if (to) sessionStorage.setItem('assistant', to);
    else sessionStorage.removeItem('assistant');
    input.current?.focus();
  };
  // A conversation of somebody who was signed in here before, or one that was deleted.
  const isGone = (failure as { status?: number } | null)?.status === 404;
  useEffect(() => {
    if (isGone) goTo(null);
  }, [isGone]);
  useEffect(() => {
    input.current?.focus();
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, last?.status, showEarlier]);

  const ask = async (question: string) => {
    const q = question.trim();
    if (!q || isWorking) return;
    setSending(true);
    setError('');
    try {
      const res = await apiFetch<{ conversationId: string }>('/v1/assistant/questions', {
        method: 'POST',
        body: JSON.stringify({ question: q, page: pathname, ...(id ? { conversationId: id } : {}) }),
      });
      setText('');
      await qc.invalidateQueries({ queryKey: ['assistant'] });
      goTo(res.conversationId);
    } catch (err) {
      setError(problem(err, 'The question was not sent. Try again.'));
    } finally {
      setSending(false);
    }
  };
  const stop = async () => {
    await apiFetch('/v1/assistant/stop', { method: 'POST' }).catch(() => undefined);
    await qc.invalidateQueries({ queryKey: ['assistant', 'conversation'] });
  };
  const forget = async (which: string) => {
    try {
      await apiFetch(`/v1/assistant/conversations/${which}`, { method: 'DELETE' });
      if (which === id) {
        setId(null);
        sessionStorage.removeItem('assistant');
      }
      await qc.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
    } catch (err) {
      setError(problem(err, 'It was not deleted. Try again.'));
    }
  };

  const first = can('money:view')
    ? ['What is waiting for me?', 'Where are we losing money?', 'Who were our largest customers this year?', 'How did we do last month?']
    : ['What is waiting for me?', 'Which quotes run out this week?', 'Which open quotes are the largest?'];

  return (
    <aside
      aria-label="Assistant"
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
      // On a phone it covers the page a link leads to.
      onClick={(e) => (e.target as HTMLElement).closest('a') && window.innerWidth < 1024 && onClose()}
      className="fixed inset-0 z-40 flex flex-col border-slate-200 bg-slate-50 lg:static lg:w-104 lg:shrink-0 lg:border-l"
    >
      <header className="flex items-center gap-1 border-b border-slate-200 bg-white px-4 py-2.5">
        <h2 className="wide mr-auto text-base font-semibold">Assistant</h2>
        <button type="button" onClick={() => goTo(null)} aria-label="New conversation" title="New conversation" className="rounded-lg p-2 text-slate-600 hover:bg-slate-100">
          <SquarePen className="h-4.5 w-4.5" />
        </button>
        <button type="button" aria-pressed={showEarlier} onClick={() => setShowEarlier(!showEarlier)} aria-label="Earlier conversations" title="Earlier conversations" className={`rounded-lg p-2 text-slate-600 hover:bg-slate-100 ${showEarlier ? 'bg-slate-100' : ''}`}>
          <History className="h-4.5 w-4.5" />
        </button>
        <button type="button" onClick={onClose} aria-label="Close the assistant" title="Close" className="rounded-lg p-2 text-slate-600 hover:bg-slate-100">
          <X className="h-4.5 w-4.5" />
        </button>
      </header>

      <div className="flex-1 overflow-y-auto" tabIndex={0} aria-label="Conversation" role="region">
        {showEarlier ? (
          <Earlier open={goTo} forget={(c) => void forget(c)} />
        ) : (
          <div className="space-y-5 p-4">
            {messages.length === 0 && (
              <>
                <p>Ask about your quotes, customers, items and {can('money:view') ? 'the records in your ERP' : 'prices'}. It can prepare a change, and you confirm it.</p>
                <Questions items={first} ask={(q) => void ask(q)} />
              </>
            )}
            {messages.map((m) =>
              m.from === 'person' ? (
                <p key={m.id} className="ml-8 w-fit max-w-full justify-self-end whitespace-pre-wrap break-words rounded-xl bg-blue-100 px-3.5 py-2.5 text-slate-900">
                  <span className="sr-only">You: </span>
                  {m.text}
                </p>
              ) : (
                <Answer key={m.id} m={m} isLast={m === last && !isWorking} ask={(q) => void ask(q)} settled={() => void qc.invalidateQueries()} />
              ),
            )}
            <div ref={end} />
          </div>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(text);
        }}
        className="border-t border-slate-200 bg-white p-3"
      >
        {error && <p role="alert" className="mb-2 text-sm text-red-700">{error}</p>}
        <div className="flex items-end gap-2">
          <textarea
            ref={input}
            aria-label="Your question"
            placeholder="Ask a question"
            rows={2}
            maxLength={2000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(text);
              }
            }}
            className="field resize-none"
          />
          {isWorking ? (
            <button type="button" onClick={() => void stop()} aria-label="Stop" title="Stop" className="btn h-9.5 w-9.5 shrink-0 px-0">
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          ) : (
            <button type="submit" disabled={!text.trim()} aria-label="Send" title="Send" className="btn btn-primary h-9.5 w-9.5 shrink-0 px-0">
              <ArrowUp className="h-4.5 w-4.5" />
            </button>
          )}
        </div>
        <p className="mt-1.5 text-xs text-slate-600">It can be wrong. Open the record before you rely on it.</p>
      </form>
    </aside>
  );
}
