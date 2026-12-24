import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate } from '../lib/format';

interface Remembered {
  id: string;
  text: string;
  sku: string;
  itemName: string;
}

interface Memory {
  on: boolean;
  wordingCount: number;
  numberCount: number;
  wordings: Array<Remembered & { timesConfirmed: number; confirmedBy: string | null; confirmedAt: string | null; inUse: boolean }>;
  numbers: Remembered[];
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function howKnown(w: Memory['wordings'][number]): string {
  if (!w.inUse) return 'Not in use';
  if (w.timesConfirmed === 0) return 'From a past quote, not confirmed yet';
  const who = [w.confirmedBy && `by ${w.confirmedBy}`, w.confirmedAt && `on ${formatDate(w.confirmedAt)}`].filter(Boolean).join(' ');
  const times = w.timesConfirmed === 1 ? 'Confirmed once' : `Confirmed ${w.timesConfirmed} times`;
  return who ? `${times}, ${w.timesConfirmed === 1 ? '' : 'last '}${who}` : times;
}

/** What approved quotes taught us about one customer, with a switch and a way to wipe it. */
export function CustomerMemory({ customerId, customerName }: { customerId: string; customerName: string }) {
  const qc = useQueryClient();
  const { can } = useAuth();
  const { notify } = useToast();
  const [asking, setAsking] = useState(false);
  const path = `/v1/customers/${customerId}/memory`;
  const { data, error } = useQuery({ queryKey: ['customer-memory', customerId], queryFn: () => apiFetch<Memory>(path) });

  const change = useMutation({
    mutationFn: (c: { url: string; init: RequestInit; done: string }) => apiFetch(c.url, c.init),
    onSuccess: async (_, c) => {
      setAsking(false);
      notify('success', c.done);
      await Promise.all([qc.invalidateQueries({ queryKey: ['customer-memory', customerId] }), qc.invalidateQueries({ queryKey: ['aliases'] })]);
    },
    onError: (err) => notify('error', err instanceof ApiError ? err.message : 'Nothing was changed. Check your connection and try again.'),
  });

  const manage = can('aliases:manage');
  const total = data ? data.wordingCount + data.numberCount : 0;
  const learned = [data?.wordingCount && plural(data.wordingCount, 'wording'), data?.numberCount && plural(data.numberCount, 'part number')]
    .filter(Boolean)
    .join(' and ');
  const forget = (kind: 'wordings' | 'numbers', r: Remembered) =>
    change.mutate({ url: `${path}/${kind}/${r.id}`, init: { method: 'DELETE' }, done: `“${r.text}” is forgotten` });
  const forgetButton = (kind: 'wordings' | 'numbers', r: Remembered) =>
    manage && (
      <button
        type="button"
        disabled={change.isPending}
        onClick={() => forget(kind, r)}
        aria-label={`Forget “${r.text}”`}
        title="Forget this"
        className="-mr-1.5 shrink-0 rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-red-700"
      >
        <X size={16} aria-hidden />
      </button>
    );

  return (
    <SectionCard title="What we remember" subtitle="Learned from quotes you approved for them. Wording that two customers share is used for everyone.">
      {error ? (
        <p className="text-sm text-slate-600">This could not be loaded. Refresh the page to try again.</p>
      ) : !data ? (
        <p className="text-sm text-slate-600">Loading…</p>
      ) : (
        <div className="space-y-4 text-sm">
          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              role="switch"
              checked={data.on}
              disabled={!manage || change.isPending}
              onChange={(e) =>
                change.mutate({
                  url: path,
                  init: { method: 'PATCH', body: JSON.stringify({ on: e.target.checked }) },
                  done: e.target.checked ? 'Learning is on for this customer' : 'Learning is off for this customer',
                })
              }
              className="mt-0.5 h-4 w-4 accent-blue-700"
            />
            <span>
              <span className="font-medium">Learn from this customer</span>
              <span className="block text-slate-600">
                {data.on
                  ? 'The next time they use the same words, the item is filled in. Nearly the same words only suggest it.'
                  : 'Off. Nothing new is learned, and what is listed here is not used.'}
              </span>
            </span>
          </label>

          {total === 0 ? (
            <p className="text-slate-600">Nothing remembered yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.wordings.map((w) => (
                <li key={w.id} className="flex items-start gap-2 py-2">
                  <span className="min-w-0 flex-1 break-words">
                    “{w.text}” means{' '}
                    <span className="font-semibold" title={w.itemName}>
                      {w.sku}
                    </span>
                    <span className="block text-xs text-slate-600">{howKnown(w)}</span>
                  </span>
                  {forgetButton('wordings', w)}
                </li>
              ))}
              {data.numbers.map((n) => (
                <li key={n.id} className="flex items-start gap-2 py-2">
                  <span className="min-w-0 flex-1 break-words">
                    Part number {n.text} means{' '}
                    <span className="font-semibold" title={n.itemName}>
                      {n.sku}
                    </span>
                  </span>
                  {forgetButton('numbers', n)}
                </li>
              ))}
            </ul>
          )}
          {total > data.wordings.length + data.numbers.length && (
            <p className="text-xs text-slate-600">The latest are shown. {total} are remembered in all.</p>
          )}

          {manage && total > 0 && (
            <button type="button" onClick={() => setAsking(true)} className="btn border-red-300 text-red-700 hover:border-red-500">
              Forget everything…
            </button>
          )}
        </div>
      )}

      <Modal open={asking} onClose={() => setAsking(false)} title={`Forget what we learned from ${customerName}?`}>
        <div className="space-y-4 text-sm text-slate-700">
          <p>
            This removes {learned} learned from their quotes. It cannot be undone.
          </p>
          <p>
            Their requests, quotes, prices and any part number list you imported stay. Learning goes on with the next quote unless you also
            turn it off.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAsking(false)} className="btn">
              Keep
            </button>
            <button
              type="button"
              disabled={change.isPending}
              onClick={() => change.mutate({ url: path, init: { method: 'DELETE' }, done: `Everything learned from ${customerName} is forgotten` })}
              className="btn border-red-700 bg-red-700 font-semibold text-white hover:border-red-800 hover:bg-red-800"
            >
              Forget everything
            </button>
          </div>
        </div>
      </Modal>
    </SectionCard>
  );
}
