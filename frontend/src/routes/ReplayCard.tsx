import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { ListImport } from '../components/ListImport';
import { SectionCard, useToast } from '../components/ui';
import { formatUnitPrice } from '../lib/format';

interface Compared {
  asked: string;
  sentSku: string | null;
  replaySku: string | null;
  result: 'same' | 'different' | 'offered' | 'blank' | 'not_in_catalog';
  sentPrice: string | null;
  replayPrice: string | null;
  priceDiffers: boolean;
}

interface ReplayQuote {
  quotationId: string;
  quoteNumber: string;
  lines: Compared[];
}

const MOST = 50;
const AT_ONCE = 50;

/** How the answers compare with what was sent, and every line to look at. */
function Comparison({ lines, pricesOnlyIn }: { lines: Array<Compared & { source: React.ReactNode }>; pricesOnlyIn: string | null }) {
  const missing = lines.filter((l) => l.result === 'not_in_catalog').length;
  const scored = lines.length - missing;
  const count = (r: Compared['result']) => lines.filter((l) => l.result === r).length;
  const toCheck = lines.filter((l) => l.result === 'different' || (l.result === 'same' && l.priceDiffers));
  const percent = (n: number) => (scored ? `${Math.round((n / scored) * 100)}%` : '0%');
  return (
    <>
      <dl className="mt-4 grid grid-cols-2 gap-3 text-sm lg:grid-cols-4">
        {(
          [
            ['Same item, matched automatically', count('same')],
            ['Needs review, right item suggested', count('offered')],
            ['Needs review', count('blank')],
            ['A different item', count('different')],
          ] as const
        ).map(([label, n]) => (
          <div key={label} className="rounded-lg border border-slate-200 p-3">
            <dt className="text-slate-600">{label}</dt>
            <dd className="text-xl font-semibold tabular-nums">{percent(n)}</dd>
            <dd className="text-xs text-slate-500">
              {n} of {scored} lines
            </dd>
          </div>
        ))}
      </dl>
      {pricesOnlyIn && <p className="mt-3 text-sm text-slate-600">Prices are not compared: {pricesOnlyIn} gives a customer’s prices only while a quote is made.</p>}
      {missing > 0 && (
        <p className="mt-3 text-sm text-slate-600">
          {missing === 1 ? 'One more line is' : `${missing} more lines are`} not counted: the item you quoted is not in the catalog here.
        </p>
      )}
      {toCheck.length > 0 && (
        <div tabIndex={0} role="region" aria-label="Differences" className="mt-4 overflow-x-auto">
          <h3 className="mb-1 text-sm font-semibold">Differences from what you sent</h3>
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-slate-600">
              <tr>
                <th className="py-1 pr-3 font-medium">Buyer asked</th>
                <th className="py-1 pr-3 font-medium">You sent</th>
                <th className="py-1 font-medium">Counterdesk now</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {toCheck.slice(0, 100).map((l, i) => (
                <tr key={i} className="align-top">
                  <td className="py-1.5 pr-3">
                    {l.asked}
                    {l.source}
                  </td>
                  <td className="py-1.5 pr-3 tabular-nums">
                    {l.sentSku}
                    {l.sentPrice && <span className="block text-slate-600">{formatUnitPrice(l.sentPrice)}</span>}
                  </td>
                  <td className="py-1.5 tabular-nums">
                    {l.replaySku}
                    {l.replayPrice && <span className="block text-slate-600">{formatUnitPrice(l.replayPrice)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {toCheck.length > 100 && <p className="mt-2 text-sm text-slate-600">The first 100 of {toCheck.length} are shown.</p>}
        </div>
      )}
    </>
  );
}

/** Quotes past requests again and sets the answer beside what was sent. */
export function ReplayCard() {
  const { notify } = useToast();
  const [quotes, setQuotes] = useState<ReplayQuote[] | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState('');
  const [useWording, setUseWording] = useState(false);
  const [pricesOnlyIn, setPricesOnlyIn] = useState<string | null>(null);

  const run = async () => {
    setRunning(true);
    setQuotes([]);
    try {
      let found: ReplayQuote[] = [];
      for (let offset = 0; offset < MOST; offset += 5) {
        const page = await apiFetch<{ total: number; quotes: ReplayQuote[]; pricesOnlyIn: string | null }>('/v1/reports/replay', {
          method: 'POST',
          body: JSON.stringify({ offset, limit: 5, useWording }),
        });
        found = [...found, ...page.quotes];
        setQuotes(found);
        setPricesOnlyIn(page.pricesOnlyIn);
        setProgress(`${found.length} of ${Math.min(MOST, page.total)} quotes`);
        if (offset + 5 >= page.total) break;
      }
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The replay stopped. Try again.');
    } finally {
      setRunning(false);
    }
  };

  const lines =
    quotes?.flatMap((q) =>
      q.lines.map((l) => ({
        ...l,
        source: (
          <Link to={`/quote/${q.quotationId}/preview`} className="block text-xs text-blue-700 hover:underline">
            {q.quoteNumber}
          </Link>
        ),
      })),
    ) ?? [];

  return (
    <SectionCard title="Replay" subtitle="Re-quotes your last 50 sent requests with today’s items and prices and compares the results. Nothing is changed.">
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <button type="button" className="btn btn-primary" disabled={running} onClick={() => void run()}>
          {running ? 'Replaying…' : 'Run the replay'}
        </button>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={useWording} disabled={running} onChange={(e) => setUseWording(e.target.checked)} />
          Include cross-references learned since then
        </label>
        <span className="text-slate-600" aria-live="polite">
          {progress}
        </span>
      </div>
      {quotes && !running && lines.length === 0 && <p className="mt-3 text-sm text-slate-600">No sent quotes to replay yet.</p>}
      {lines.length > 0 && <Comparison lines={lines} pricesOnlyIn={pricesOnlyIn} />}
    </SectionCard>
  );
}

/** Scores Counterdesk on quotes sent before it was here, from a spreadsheet of them. */
export function PastQuotesCard() {
  const { notify } = useToast();
  const [lines, setLines] = useState<Array<Compared & { quote: string | null }>>([]);
  const [pricesOnlyIn, setPricesOnlyIn] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const running = progress !== null && progress.done < progress.of;

  const score = async (records: unknown[]) => {
    setLines([]);
    setProgress({ done: 0, of: records.length });
    try {
      for (let at = 0; at < records.length; at += AT_ONCE) {
        const page = await apiFetch<{ lines: Array<Compared & { quote: string | null }>; pricesOnlyIn: string | null }>('/v1/reports/past-quotes', {
          method: 'POST',
          body: JSON.stringify({ lines: records.slice(at, at + AT_ONCE) }),
        });
        setLines((all) => [...all, ...page.lines]);
        setPricesOnlyIn(page.pricesOnlyIn);
        setProgress({ done: Math.min(at + AT_ONCE, records.length), of: records.length });
      }
    } catch (err) {
      setProgress(null);
      notify('error', err instanceof ApiError ? err.message : 'The check stopped. The lines done so far are shown.');
    }
  };

  return (
    <SectionCard
      title="Test on past quotes"
      subtitle="Upload a spreadsheet with the buyer’s text and the item you quoted, one per row. Each row is matched again and compared. Nothing is saved."
    >
      {!running && <ListImport<unknown> kind="past_quotes" what={['line', 'lines']} action="Check" onDone={(r) => void score(r.records ?? [])} />}
      {progress && (
        <p className="mt-3 text-sm text-slate-600" aria-live="polite">
          {progress.done.toLocaleString()} of {progress.of.toLocaleString()} lines checked
        </p>
      )}
      {lines.length > 0 && (
        <Comparison pricesOnlyIn={pricesOnlyIn} lines={lines.map((l) => ({ ...l, source: l.quote ? <span className="block text-xs text-slate-500">{l.quote}</span> : null }))} />
      )}
    </SectionCard>
  );
}
