import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { formatRelativeAge } from '../lib/format';

interface UnreadItem {
  id: string;
  subject: string | null;
  from: string;
  text: string;
  receivedAt: string;
}

/** Mail that is still waiting to be read. Usually empty; it fills up when the AI service is down. */
export function useUnreadMail() {
  return useQuery({
    queryKey: ['today', 'unread-mail'],
    queryFn: () => apiFetch<{ items: UnreadItem[] }>('/v1/today/unread-mail'),
    refetchInterval: 60_000,
  });
}

export function UnreadMail() {
  const items = useUnreadMail().data?.items ?? [];
  if (!items.length) return null;
  return (
    <section>
      <h2 className="font-semibold">Arrived, not read yet</h2>
      <p className="mb-2 mt-0.5 text-sm text-slate-600">
        Reading takes longer than usual. It is tried again by itself. If a buyer is in a hurry, open the email and answer it yourself.
      </p>
      <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white text-sm">
        {items.map((m) => (
          <li key={m.id}>
            <details className="px-4 py-3">
              <summary className="cursor-pointer">
                <span className="font-semibold">{m.subject || 'No subject'}</span>{' '}
                <span className="break-all text-slate-600">
                  {m.from}, {formatRelativeAge(m.receivedAt)} ago
                </span>
              </summary>
              <p className="mt-2 whitespace-pre-wrap break-words text-slate-700">{m.text || 'The email has no text, only attachments.'}</p>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
