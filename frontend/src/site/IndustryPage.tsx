import React from 'react';
import { HexMark } from '../components/HexMark';
import { Frame, Photo } from './Frame';
import { PilotForm } from './PilotForm';
import { TRADES } from './trades';
import type { Trade } from './trades/trade';
import { TryIt } from './TryIt';

/** One trade: its own demo, what the rules read in its lines, and where they stop. */
export function IndustryPage({ trade }: { trade: Trade }) {
  const others = TRADES.filter((t) => t !== trade);
  return (
    <Frame onBlue>
      <div className="rail bg-blue-900 text-white">
        <div className="site pb-16 pt-10 lg:pb-24 lg:pt-14">
          <div className="grid gap-x-24 gap-y-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:items-end">
            <h1 className="site-h1">{trade.title}</h1>
            <div>
              <p className="text-lg leading-relaxed text-pretty text-blue-100">{trade.lead}</p>
              <a href="#pilot" className="site-btn site-btn-white mt-5 sm:hidden">
                Request a pilot
              </a>
            </div>
          </div>
          <div className="mt-10 lg:mt-14">
            <TryIt example={trade} />
          </div>
        </div>
      </div>

      <section className="site py-20 lg:py-28">
        <h2 className="site-h2 max-w-2xl">What it reads in one line</h2>
        <p className="mt-4 max-w-3xl text-lg leading-relaxed text-pretty text-slate-700">Size, material and the rest are compared with your item. If one of them disagrees, that item is not used.</p>
        <Anatomy pieces={trade.anatomy} />
      </section>

      <section className="bg-slate-100">
        <div className={`site grid items-center gap-x-20 gap-y-10 py-20 lg:py-28 ${trade.photo ? 'lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]' : ''}`}>
          <div>
            <h2 className="site-h2">Their words, your item list</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
              Buyers abbreviate, and so do item lists, rarely in the same way. These pairs are matched without a cross-reference.
            </p>
            <table className="mt-8 w-full border-y border-slate-300 text-left max-sm:block">
              <thead className="text-sm text-slate-600 max-sm:sr-only">
                <tr className="border-b border-slate-300">
                  <th className="w-1/2 py-3 pr-6 font-medium">The buyer writes</th>
                  <th className="py-3 font-medium">Your ERP has</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-300 max-sm:block">
                {trade.sameAs.map((s) => (
                  <tr key={s.buyer} className="align-top max-sm:block max-sm:py-4">
                    <td className="py-4 pr-6 max-sm:block max-sm:py-0">“{s.buyer}”</td>
                    <td className="py-4 font-semibold max-sm:block max-sm:py-0 max-sm:pt-1">{s.list}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {trade.photo && <Photo {...trade.photo} sizes="(min-width: 1024px) 34vw, 100vw" className="aspect-3/2 w-full rounded-xl object-cover lg:aspect-4/5" />}
        </div>
      </section>

      <section className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:py-28">
        <div>
          <h2 className="site-h2">What it asks you</h2>
          <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">When the buyer left something out, the line stays blank and names what is missing.</p>
        </div>
        <Stops stops={trade.stops} />
      </section>

      <section className="bg-slate-100">
        <div className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-2 lg:py-24">
          <div>
            <h2 className="site-h2">{trade.test.title}</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">{trade.test.text}</p>
            <p className="mt-4 max-w-prose text-slate-700">{trade.test.limits}</p>
          </div>
          <div>
            <h2 className="site-h2">What it does not do</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">{trade.not}</p>
            <p className="mt-4 max-w-prose text-slate-700">
              See{' '}
              <a href="/#how" className="link underline">
                how a request becomes an order
              </a>
              ,{' '}
              <a href="/#erp" className="link underline">
                which ERPs connect
              </a>{' '}
              and{' '}
              <a href="/pricing" className="link underline">
                what it costs
              </a>
              . There are also pages for{' '}
              {others.map((o, i) => (
                <React.Fragment key={o.path}>
                  {i > 0 && ' and '}
                  <a href={o.path} className="link underline">
                    {o.name}
                  </a>
                </React.Fragment>
              ))}
              .
            </p>
          </div>
        </div>
      </section>

      <section id="pilot" className="rail scroll-mt-6 bg-blue-900 text-white">
        <div className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-2 lg:py-28">
          <div className="flex flex-col">
            <h2 className="site-h2">Try it on your own requests</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-blue-100">
              Bring 20 to 50 old requests for {trade.name} and the quotes you sent for them. We load your items, run the requests, and go through the result with you
              line by line.
            </p>
            <Photo
              name="dock"
              width={960}
              height={640}
              sizes="(min-width: 1024px) 45vw, 100vw"
              alt="Three blue loading dock doors, numbered 9, 8 and 7, with yellow posts between them"
              className="mt-10 min-h-56 w-full flex-1 rounded-xl object-cover max-lg:aspect-3/2"
            />
          </div>
          <PilotForm />
        </div>
      </section>
    </Frame>
  );
}

/** Lines the rules leave open, with the question they ask. */
export function Stops({ stops }: { stops: ReadonlyArray<Trade['stops'][number]> }) {
  return (
    <dl className="divide-y divide-slate-200 border-y border-slate-200">
      {stops.map((s) => (
        <div key={s.wrote} className="grid gap-x-8 gap-y-2 py-5 sm:grid-cols-2">
          <dt className="text-slate-700">“{s.wrote}”</dt>
          <dd>
            <p className="flex items-start gap-2 font-semibold">
              <HexMark state="open" className="mt-0.5 h-5 w-5" />
              {s.says}
            </p>
            <p className="mt-1 text-sm text-slate-600 sm:pl-7">{s.why}</p>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The line with each piece dimensioned, the way a part is on a drawing. */
function Anatomy({ pieces }: { pieces: Trade['anatomy'] }) {
  return (
    <ul className="mt-12 flex flex-wrap items-start gap-x-5 gap-y-10 sm:gap-x-7">
      {pieces.map((p) => (
        <li key={p.wrote} className="flex flex-col">
          <span className="wide whitespace-nowrap text-3xl font-semibold leading-none sm:text-4xl lg:text-6xl">{p.wrote}</span>
          {p.is && (
            <>
              <svg aria-hidden="true" className="mt-4 h-3 w-full overflow-visible text-blue-600" preserveAspectRatio="none" viewBox="0 0 100 12">
                <path d="M0 0v12M100 0v12M0 6h100" fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </svg>
              <span className="mt-2 text-center text-slate-700">{p.is}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
