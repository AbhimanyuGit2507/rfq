import React, { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Bell } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatRelativeAge } from '../lib/format';

export interface Notice {
  id: string;
  kind: string;
  payload: { quotationId?: string; quoteNumber?: string; rfqId?: string; buyerName?: string | null; note?: string | null; reason?: string };
  readAt: string | null;
  createdAt: string;
}

/** What happened, in words, and where to go about it. */
export function describeNotice(n: Notice): { title: string; detail?: string; to: string } {
  const p = n.payload;
  const who = p.buyerName || 'The buyer';
  switch (n.kind) {
    case 'buyer.accepted':
      return { title: `${who} accepted ${p.quoteNumber}`, detail: p.note ?? undefined, to: `/quote/${p.quotationId}/preview` };
    case 'buyer.question':
      return { title: `${who} asked about ${p.quoteNumber}`, detail: p.note ?? undefined, to: `/quote/${p.quotationId}/preview` };
    case 'followup.due':
      return { title: `Time to follow up on ${p.quoteNumber}`, to: '/followups' };
    case 'rfq.failed':
      return { title: 'A request could not be quoted', detail: p.reason, to: `/rfq/${p.rfqId}` };
    case 'intake.failed':
      return { title: 'An email could not be read', detail: p.reason, to: '/inbox' };
    default:
      return { title: 'A new request is ready', to: p.rfqId ? `/rfq/${p.rfqId}` : '/inbox' };
  }
}

export function useNotices() {
  return useQuery({
    queryKey: ['notifications'],
    queryFn: () => apiFetch<{ unread: number; items: Notice[] }>('/v1/notifications'),
    refetchInterval: 60_000,
  });
}

export function NotificationBell({ align = 'left' }: { align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false);
  const { data } = useNotices();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const unread = data?.unread ?? 0;

  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const markRead = async (ids?: string[]) => {
    await apiFetch('/v1/notifications/read', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) });
    await qc.invalidateQueries({ queryKey: ['notifications'] });
  };

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-label={unread ? `Alerts, ${unread} unread` : 'Alerts'}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`relative rounded-lg p-2 ${align === 'right' ? 'text-slate-700 hover:bg-slate-100' : 'text-blue-100 hover:bg-blue-800'}`}
      >
        <Bell className="h-4 w-4" />
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-amber-300 px-1 text-center text-[0.6875rem] font-semibold leading-4 text-slate-900">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div
          className={`absolute top-full z-40 mt-1 w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-200 bg-white text-slate-900 shadow-lg ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
            <span className="text-sm font-semibold">Alerts</span>
            {unread > 0 && (
              <button type="button" onClick={() => void markRead()} className="text-xs font-medium text-blue-700">
                Mark all read
              </button>
            )}
          </div>
          {data?.items.length ? (
            <ul className="max-h-96 overflow-auto">
              {data.items.map((n) => {
                const d = describeNotice(n);
                return (
                  <li key={n.id} className="border-b border-slate-100 last:border-0">
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        void markRead([n.id]);
                        navigate(d.to);
                      }}
                      className="block w-full px-3 py-2 text-left hover:bg-blue-50"
                    >
                      <span className={`block text-sm ${n.readAt ? '' : 'font-semibold'}`}>{d.title}</span>
                      {d.detail && <span className="line-clamp-2 block text-xs text-slate-600">{d.detail}</span>}
                      <span className="block text-xs text-slate-500">{formatRelativeAge(n.createdAt)} ago</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-3 py-6 text-center text-sm text-slate-600">Nothing yet.</p>
          )}
        </div>
      )}
    </div>
  );
}
