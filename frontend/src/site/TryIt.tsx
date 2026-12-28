import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HexMark } from '../components/HexMark';
import { readEmail } from './reader';
import type { Example, ShelfItem } from './trades/trade';

const dollars = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const cost = (item: ShelfItem, qty: number) => (Math.round(Number(item.price) * 100) * qty) / 100;

/** Runs before the first paint in the browser and is left out while the page is written at build time. */
const useMeasure = typeof window === 'undefined' ? () => undefined : useLayoutEffect;

/** The buyer's email, which the visitor can change, and what the product's own rules make of each line. */
export function TryIt({ example }: { example: Example }) {
  const { shelf, sample, pairs } = example;
  const [email, setEmail] = useState(sample);
  const [picked, setPicked] = useState<Record<string, ShelfItem>>({});
  const lines = useMemo(() => readEmail(email, example), [email, example]);
  const rows = lines.flatMap(({ text, qty, answer }, at) => {
    if (answer.state === 'words') return [];
    const mine = picked[text];
    const item = answer.state === 'settled' ? answer.item : mine;
    return [{ at, text, qty: qty ?? 1, noQty: qty === null, answer, item }];
  });
  const open = rows.filter((r) => !r.item).length;
  const total = rows.reduce((sum, r) => sum + (r.item ? cost(r.item, r.qty) : 0), 0);

  const bench = useRef<HTMLDivElement>(null);
  const [scribed, setScribed] = useState<string[]>([]);
  const shape = rows.map((r) => `${r.at}${r.item ? 's' : 'o'}`).join();
  useMeasure(() => {
    const box = bench.current;
    if (!box) return;
    const draw = () => {
      const o = box.getBoundingClientRect();
      const ends = [...box.querySelectorAll<HTMLElement>('[data-answer]')].map((to) => {
        const from = box.querySelector(`[data-line="${to.dataset.answer}"]`)!.getBoundingClientRect();
        const end = to.getBoundingClientRect();
        return { x1: from.right - o.left, y1: from.top + 16 - o.top, x2: end.left - o.left, y2: end.top + 28 - o.top };
      });
      // Set side by side these run in a gap between the two sheets. One above the other there is none.
      if (!ends[0] || ends[0].x2 - ends[0].x1 < 24) return setScribed([]);
      const step = (ends[0].x2 - ends[0].x1) / (ends.length + 1);
      setScribed(ends.map((e, i) => `M${e.x1} ${e.y1}H${e.y2 >= e.y1 ? e.x2 - step * (i + 1) : e.x1 + step * (i + 1)}V${e.y2}H${e.x2}`));
    };
    draw();
    const watch = new ResizeObserver(draw);
    watch.observe(box);
    return () => watch.disconnect();
  }, [shape, email]);

  return (
    <div>
      <div ref={bench} className="relative grid items-start gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:gap-24">
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full max-lg:hidden" fill="none" stroke="var(--color-blue-300)" strokeWidth="1.5">
          {scribed.map((d, i) => (
            <path key={i} d={d} pathLength={1} className="scribe" />
          ))}
        </svg>

        <div className="rounded-xl bg-white text-slate-900">
          <label htmlFor="try-email" className="block px-5 pt-4 text-sm text-slate-600">
            <span className="font-semibold text-slate-900">Change this email</span> and watch the quote follow
          </label>
          <div className="relative px-3 pb-4 pt-2">
            {/* The same text underneath, to mark the lines that are open. */}
            <div aria-hidden="true" className="min-h-64 pb-8 text-base leading-8 text-transparent lg:min-h-80">
              {lines.map((l, i) => {
                const row = rows.find((r) => r.at === i);
                return (
                  <div key={i} data-line={i} className="whitespace-pre-wrap break-words px-2">
                    <span className={row && !row.item ? 'rounded-sm bg-amber-200 box-decoration-clone py-0.5' : ''}>{l.text || '\u200b'}</span>
                  </div>
                );
              })}
            </div>
            <textarea
              id="try-email"
              value={email}
              maxLength={1200}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setEmail(e.target.value.split('\n').slice(0, 12).join('\n'))}
              className="absolute inset-x-3 inset-y-2 resize-none overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-transparent px-2 text-base leading-8"
              style={{ width: 'calc(100% - 1.5rem)' }}
            />
          </div>
        </div>

        <section aria-label="The quote" className="overflow-hidden rounded-xl bg-white text-slate-900">
          <ul className="divide-y divide-slate-200">
            {rows.map((r) => (
              <li key={r.at} data-answer={r.at} className={r.item ? 'bg-white' : 'bg-amber-200'}>
                {r.item ? (
                  <div className="flex items-start gap-3 px-5 py-3.5">
                    <HexMark state="settled" className="mt-0.5 h-5 w-5" />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold">{r.item.name}</p>
                      <p className="text-sm text-slate-600">
                        {r.answer.state === 'settled' && r.answer.why.startsWith('“') && <span className="block">{r.answer.why}</span>}
                        {r.noQty ? 'No quantity given, so 1' : r.qty.toLocaleString('en-US')} at {dollars(Number(r.item.price))}
                        {r.answer.state === 'open' && (
                          <>
                            {', '}
                            <button
                              type="button"
                              className="link"
                              onClick={() => setPicked(({ [r.text]: _, ...rest }) => rest)}
                            >
                              chosen by you, undo
                            </button>
                          </>
                        )}
                      </p>
                    </div>
                    <p className="font-semibold tabular-nums">{dollars(cost(r.item, r.qty))}</p>
                  </div>
                ) : (
                  r.answer.state === 'open' && (
                    <div className="flex items-start gap-3 px-5 py-3.5">
                      <HexMark state="open" className="mt-0.5 h-5 w-5" />
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold">{r.answer.title}</p>
                        {r.answer.detail && <p className="text-sm">{r.answer.detail}.</p>}
                        <div className="mt-2 flex flex-wrap gap-2">
                          {r.answer.choices.map((c) => (
                            <button
                              key={c.sku}
                              type="button"
                              onClick={() => setPicked({ ...picked, [r.text]: c })}
                              className="rounded-lg bg-white px-3 py-2 text-left text-sm font-medium text-blue-700 hover:bg-blue-50"
                            >
                              {c.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )
                )}
              </li>
            ))}
            {rows.length === 0 && <li className="px-5 py-6 text-slate-700">Type a line such as “{sample.split('\n')[1]}”.</li>}
          </ul>
          <p aria-live="polite" className="flex flex-wrap items-baseline justify-between gap-x-6 border-t border-slate-200 bg-slate-50 px-5 py-3.5">
            <span className="text-sm text-slate-700">{open === 0 ? (rows.length > 0 ? 'Ready for you to approve' : 'Nothing to quote yet') : open === 1 ? '1 line needs review' : `${open} lines need review`}</span>
            <span>
              <span className="text-xl font-semibold tabular-nums">{dollars(total)}</span> <span className="text-sm text-slate-700">{open > 0 && 'so far'}</span>
            </span>
          </p>
        </section>
      </div>

      <div className="mt-5 max-w-3xl text-sm text-blue-100">
        <p>
          This runs Counterdesk’s own checks in your browser, on a made-up item list with made-up prices. Nothing you type is sent anywhere.{' '}
          {pairs
            ? `There is no AI on this page, so it knows only a few pairs of words, such as “${pairs[0]!.buyer}” for “${pairs[0]!.item}”. In the product, AI finds them in your own item list, and reads full sentences, spreadsheets, PDFs and scans.`
            : 'In the product, AI also reads full sentences, spreadsheets, PDFs and scans.'}
        </p>
        <details className="mt-2">
          <summary className="w-fit cursor-pointer py-1 font-medium text-white underline underline-offset-2">See the {shelf.length} items in the list</summary>
          <ul className="mt-2 grid gap-x-10 gap-y-1 sm:grid-cols-2">
            {shelf.map((i) => (
              <li key={i.sku}>{i.name}</li>
            ))}
          </ul>
        </details>
      </div>
    </div>
  );
}
