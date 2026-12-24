import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { formatUnitPrice } from '../lib/format';

interface ReplayQuote {
  quotationId: string;
  quoteNumber: string;
  lines: Array<{
    asked: string;
    sentSku: string | null;
    replaySku: string | null;
    result: 'same' | 'different' | 'offered' | 'blank';
    sentPrice: string;
    replayPrice: string | null;
    priceDiffers: boolean;
  }>;
}

const MOST = 50;

/** Quotes past requests again and sets the answer beside what was sent. */
export function ReplayCard() {
  const { notify } = useToast();
  const [quotes, setQuotes] = useState<ReplayQuote[] | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState('');
  const [useWording, setUseWording] = useState(false);

  const run = async () => {
    setRunning(true);
    setQuotes([]);
    try {
      let found: ReplayQuote[] = [];
      for (let offset = 0; offset < MOST; offset += 5) {
        const page = await apiFetch<{ total: number; quotes: ReplayQuote[] }>('/v1/reports/replay', {
          method: 'POST',
          body: JSON.stringify({ offset, limit: 5, useWording }),
        });
        found = [...found, ...page.quotes];
        setQuotes(found);
        setProgress(`${found.length} of ${Math.min(MOST, page.total)} quotes`);
        if (offset + 5 >= page.total) break;
      }
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The replay stopped. Try again.');
    } finally {
      setRunning(false);
    }
  };

  const lines = quotes?.flatMap((q) => q.lines.map((l) => ({ ...l, quote: q }))) ?? [];
  const count = (r: ReplayQuote['lines'][number]['result']) => lines.filter((l) => l.result === r).length;
  const toCheck = lines.filter((l) => l.result === 'different' || l.priceDiffers);
  const percent = (n: number) => (lines.length ? `${Math.round((n / lines.length) * 100)}%` : '0%');

  return (
    <SectionCard title="Replay" subtitle="Quote your last 50 sent requests again, with today’s items and prices, and compare. Nothing is changed.">
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <button type="button" className="btn btn-primary" disabled={running} onClick={() => void run()}>
          {running ? 'Replaying…' : 'Run the replay'}
        </button>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={useWording} disabled={running} onChange={(e) => setUseWording(e.target.checked)} />
          Use what has been learned since
        </label>
        <span className="text-slate-600" aria-live="polite">
          {progress}
        </span>
      </div>

      {quotes && !running && lines.length === 0 && <p className="mt-3 text-sm text-slate-600">No sent quotes to replay yet.</p>}

      {lines.length > 0 && (
        <>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm lg:grid-cols-4">
            {[
              ['Same item, by itself', count('same')],
              ['Left to you, item suggested', count('offered')],
              ['Left to you', count('blank')],
              ['A different item', count('different')],
            ].map(([label, n]) => (
              <div key={label} className="rounded-lg border border-slate-200 p-3">
                <dt className="text-slate-600">{label}</dt>
                <dd className="text-xl font-semibold tabular-nums">{percent(n as number)}</dd>
                <dd className="text-xs text-slate-500">
                  {n} of {lines.length} lines
                </dd>
              </div>
            ))}
          </dl>
          {toCheck.length > 0 && (
            <div tabIndex={0} role="region" aria-label="Table" className="mt-4 overflow-x-auto">
              <h3 className="mb-1 text-sm font-semibold">Where it disagrees with what you sent</h3>
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-600">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Buyer asked</th>
                    <th className="py-1 pr-3 font-medium">You sent</th>
                    <th className="py-1 font-medium">Replay</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {toCheck.slice(0, 100).map((l, i) => (
                    <tr key={i} className="align-top">
                      <td className="py-1.5 pr-3">
                        {l.asked}
                        <Link to={`/quote/${l.quote.quotationId}/preview`} className="block text-xs text-blue-700 hover:underline">
                          {l.quote.quoteNumber}
                        </Link>
                      </td>
                      <td className="py-1.5 pr-3 tabular-nums">
                        {l.sentSku}
                        <span className="block text-slate-600">{formatUnitPrice(l.sentPrice)}</span>
                      </td>
                      <td className="py-1.5 tabular-nums">
                        {l.replaySku}
                        {l.replayPrice && <span className="block text-slate-600">{formatUnitPrice(l.replayPrice)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}
