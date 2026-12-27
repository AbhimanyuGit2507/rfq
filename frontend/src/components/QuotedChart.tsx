import React, { useState } from 'react';
import { formatDate, formatMoney, usualCurrency } from '../lib/format';

export interface Over {
  step: 'day' | 'week' | 'month';
  rows: Array<{ from: string; requests: number; quotes: number; value: string }>;
}

const HIGH = 180;
const EACH = { day: 'day', week: 'week', month: 'month' };

/** The next round number up, so the axis reads 0, 500, 1,000 and not 0, 431, 862. */
export function roundUp(most: number): number {
  if (most <= 0) return 100;
  const unit = 10 ** Math.floor(Math.log10(most));
  return [1, 2, 4, 5, 10].map((n) => n * unit).find((n) => n >= most)!;
}

const compact = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: usualCurrency(), maximumFractionDigits: n < 10 ? 2 : 0, ...(n >= 10_000 ? { notation: 'compact' as const, maximumFractionDigits: 1 } : {}) }).format(n);

const named = (step: Over['step'], from: string) =>
  step === 'month'
    ? new Date(`${from}T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
    : step === 'week'
      ? `Week of ${formatDate(from)}`
      : formatDate(from);

/** What was quoted in each day, week or month. */
export function QuotedChart({ over }: { over: Over }) {
  const [at, setAt] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const { step, rows } = over;
  const top = roundUp(Math.max(0, ...rows.map((r) => Number(r.value))));
  const shown = at === null ? null : rows[at];
  const short = (from: string) =>
    new Date(`${from}T12:00:00`).toLocaleDateString('en-US', step === 'month' ? { month: 'short' } : { month: 'short', day: 'numeric' });
  // As many dates as fit without touching, the last one always among them.
  const every = Math.max(1, Math.ceil(rows.length / 7));

  return (
    <div className="border-t border-slate-200 px-5 pb-4 pt-4">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="font-semibold">Value approved or sent each {EACH[step]}</h2>
        <button type="button" className="link text-xs" onClick={() => setAsTable(!asTable)}>
          {asTable ? 'Show the chart' : 'Show the numbers'}
        </button>
      </div>

      {asTable ? (
        <div tabIndex={0} role="region" aria-label="Numbers" className="max-h-72 overflow-auto rounded-lg border border-slate-200">
          <table className="data">
            <thead>
              <tr>
                <th>{step === 'day' ? 'Day' : step === 'week' ? 'Week' : 'Month'}</th>
                <th className="num">Requests</th>
                <th className="num">Quotes</th>
                <th className="num">Value</th>
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((r) => (
                <tr key={r.from}>
                  <td>{named(step, r.from)}</td>
                  <td className="num">{r.requests}</td>
                  <td className="num">{r.quotes}</td>
                  <td className="num">{formatMoney(r.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex gap-3" onPointerLeave={() => setAt(null)}>
          <div className="relative w-12 shrink-0 text-right text-xs text-slate-600 tabular-nums" style={{ height: HIGH }} aria-hidden="true">
            {[1, 0.5, 0].map((share) => (
              <span key={share} className="absolute right-0 -translate-y-1/2" style={{ top: HIGH * (1 - share) }}>
                {compact(top * share)}
              </span>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            {/* Everything drawn here is also in the numbers, which a screen reader and a keyboard can reach. */}
            <div className="relative" style={{ height: HIGH }} role="img" aria-label={`Bars for ${rows.length} ${EACH[step]}s, the highest ${formatMoney(Math.max(0, ...rows.map((r) => Number(r.value))))}`}>
              {[1, 0.5, 0].map((share) => (
                <div key={share} className="absolute inset-x-0 border-t border-slate-200" style={{ top: HIGH * (1 - share) }} />
              ))}
              <div className="absolute inset-0 flex items-end gap-0.5">
                {rows.map((r, i) => (
                  <div
                    key={r.from}
                    onPointerEnter={() => setAt(i)}
                    className={`flex h-full min-w-0 flex-1 items-end justify-center rounded-sm ${at === i ? 'bg-blue-50' : ''}`}
                  >
                    <span className="block w-full max-w-6 rounded-t bg-blue-500" style={{ height: (HIGH * Number(r.value)) / top }} />
                  </div>
                ))}
              </div>
              {shown && (
                <div
                  className="pointer-events-none absolute top-0 z-10 w-44 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs shadow-lg"
                  style={at! < rows.length / 2 ? { left: `calc(${((at! + 1) / rows.length) * 100}% + 8px)` } : { right: `calc(${((rows.length - at!) / rows.length) * 100}% + 8px)` }}
                >
                  <div className="text-slate-600">{named(step, shown.from)}</div>
                  <div className="text-base font-semibold text-slate-900">{formatMoney(shown.value)}</div>
                  <div>
                    {shown.quotes} {shown.quotes === 1 ? 'quote' : 'quotes'}, {shown.requests} {shown.requests === 1 ? 'request' : 'requests'} in
                  </div>
                </div>
              )}
            </div>
            <div className="mt-2 flex gap-0.5 text-xs text-slate-600" aria-hidden="true">
              {rows.map((r, i) => (
                <span key={r.from} className="relative h-4 min-w-0 flex-1">
                  {(rows.length - 1 - i) % every === 0 && (
                    <span className={`absolute whitespace-nowrap ${i === rows.length - 1 && every > 1 ? 'right-0' : 'left-1/2 -translate-x-1/2'}`}>{short(r.from)}</span>
                  )}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
