import React from 'react';
import { HexMark } from '../components/HexMark';
import { PLANS } from '@cd/contracts/plans';
import { Frame, Photo } from './Frame';
import { PilotForm } from './PilotForm';
import { TryIt } from './TryIt';

/** What the buyer wrote, and what the rules say about it. `reader.test.ts` checks these against the rules. */
export const STOPS = [
  { wrote: '3/8-16 x 1-1/2 hex bolts', says: 'Which grade: grade 8 or grade 5?', why: 'Both are on the shelf, and the buyer did not say.' },
  { wrote: '500 3/8 washers', says: 'Which product: flat washer or lock washer?', why: 'The size fits both.' },
  { wrote: '20 ea 1/4-20 x 1 ss hex bolt', says: 'Which material: stainless 304 or stainless 316?', why: '“ss” is either one, and only one of them lasts in salt water.' },
];

/** 60 requests to the made-up company, written to Odoo 18 and to Odoo 19 with the same result. */
const RESULT = { right: 285, rightlyOpen: 68, leftThoughClear: 7, wrong: 0 };
const LINES = RESULT.right + RESULT.rightlyOpen + RESULT.leftThoughClear;

/** What `packages/eval/src/trading-history.ts` plants in the books that were loaded into Odoo 18 and 19. */
const PLANTED = { cases: 43, deadStock: 231 };
const LOSSES = [
  ['Supplier bills', 'Entered twice, above the price on your order, or for more than came in.'],
  ['Sales', 'Delivered but never invoiced, sold below cost, or still at the old price after your cost went up.'],
  ['What is slipping away', 'Invoices past due, regular customers who stopped buying, late supplier orders and stock nobody buys.'],
] as const;

const QUESTIONS = [
  ['Does it send anything on its own?', 'No. A person approves every quote before it can go out. If a price is below the margin you set, a manager has to approve it as well.'],
  [
    'What if it picks the wrong item?',
    'It fills in a line only when one item fits everything the buyer wrote, and shows you why. You see the buyer’s own words beside every line and can change any of them before you approve.',
  ],
  [
    'Can I ask it questions?',
    'Yes. The built-in assistant looks up your quotes, customers, items and ERP records, links what it found, and marks a number it cannot trace. It can prepare a change, such as a new reminder, and nothing happens until you confirm it.',
  ],
  ['Do we have to replace our ERP?', 'No. Your items, customers and prices stay where they are. Counterdesk reads them and writes back the quote or the order.'],
  [
    'Does it work for what we sell?',
    'It knows fasteners best: threads, grades, materials, heads and finishes. Other lines match by part number and by the words in your item list, and more of them will be left for you to settle.',
  ],
  [
    'What does it cost?',
    `A pilot is $${PLANS.pilot.once} once. After that you pay by the number of requests, from $${PLANS.lite.monthly} a month for ${PLANS.lite.requests}, however many people use it.`,
  ],
] as const;

export function HomePage() {
  return (
    <Frame onBlue>
      <div className="rail bg-blue-900 text-white">
        <div className="site pb-16 pt-10 lg:pb-24 lg:pt-14">
          <div className="grid gap-x-24 gap-y-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:items-end">
            <h1 className="site-h1">Turn a buyer’s messy email into a priced quote</h1>
            <div>
              <p className="text-lg leading-relaxed text-blue-100">
                Counterdesk finds each item in your catalog, prices it for that customer, and asks you about any line it isn’t sure of. You approve, then it goes out.
              </p>
              <a href="#pilot" className="site-btn site-btn-white mt-5 sm:hidden">
                Ask for a pilot
              </a>
            </div>
          </div>
          <div className="mt-10 lg:mt-14">
            <TryIt />
          </div>
        </div>
      </div>

      <section className="site grid items-center gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,6fr)_minmax(0,7fr)] lg:py-28">
        <Photo
          name="bins"
          width={960}
          height={640}
          sizes="(min-width: 1024px) 40vw, 100vw"
          alt="Compartments of zinc screws, sorted by type and length"
          className="aspect-3/2 w-full rounded-xl object-cover lg:aspect-4/5"
        />
        <div>
          <h2 className="site-h2">It asks before it guesses</h2>
          <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
            A wrong bolt costs more than a question. When a line fits two items, or has a word Counterdesk can’t place, the line stays blank until somebody at your
            company answers.
          </p>
          <dl className="mt-8 divide-y divide-slate-200 border-y border-slate-200">
            {STOPS.map((s) => (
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
        </div>
      </section>

      <section id="how" className="scroll-mt-6 bg-slate-100">
        <div className="site py-20 lg:py-28">
          <h2 className="site-h2 max-w-2xl">From the buyer’s email to an order in your ERP</h2>
          <div className="mt-12 grid items-start gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]">
            <img
              src="/site/workbench-1680.webp"
              srcSet="/site/workbench-840.webp 840w, /site/workbench-1680.webp 1680w"
              sizes="(min-width: 1024px) 60vw, 100vw"
              width={1680}
              height={1290}
              loading="lazy"
              decoding="async"
              alt="Counterdesk with a buyer’s email on the left. On the right two of its six lines need an answer, and four are ready."
              className="w-full rounded-xl border border-slate-300"
            />
            <ol className="site-steps">
              <Step n={1} title="The request arrives">
                Your quotes mailbox passes the email on. Counterdesk reads it, along with any spreadsheet, PDF or scan attached to it.
              </Step>
              <Step n={2} title="Most lines are filled in">
                Each one shows the item, that customer’s price and the reason it was picked.
              </Step>
              <Step n={3} title="You settle the rest">
                Open lines come first, with the likely items under them. Press a key to choose. Prices below your margin go to a manager.
              </Step>
            </ol>
          </div>
          <div className="mt-16 grid items-center gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,4fr)_minmax(0,3fr)_minmax(0,4fr)]">
            <ol start={4} className="site-steps max-lg:order-1">
              <Step n={4} title="The buyer says yes online">
                They get your quote as a PDF and as a page under your name, and can accept it or ask a question from a phone.
              </Step>
              <Step n={5} title="The order is in your ERP">
                Counterdesk writes the quote and the order once, then reads them back to check.
              </Step>
            </ol>
            <img
              src="/site/buyer-780.webp"
              width={780}
              height={1300}
              loading="lazy"
              decoding="async"
              alt="The quote as the buyer sees it on a phone, with the button to accept it"
              className="mx-auto w-full max-w-72 rounded-2xl border border-slate-300 bg-white"
            />
            <Photo
              name="carton"
              width={960}
              height={640}
              sizes="(min-width: 1024px) 30vw, 100vw"
              alt="A shipping carton printed with PO number, item number and description"
              className="aspect-3/2 w-full rounded-xl object-cover lg:aspect-4/5 lg:object-right"
            />
          </div>
        </div>
      </section>

      <section className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:py-28">
        <div>
          <h2 className="site-h2">{LINES} lines, none filled in wrong</h2>
          <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
            We made up a fastener company with its items, customers and prices, put it into Odoo, and sent it 60 requests. Every quote in Odoo matched ours.
          </p>
          <p className="mt-4 max-w-prose text-slate-700">
            The company was invented and the requests were plain lists, so this is not what to expect from your buyers. In a pilot we run it on your own old requests
            first, and you see the score before you rely on it.
          </p>
        </div>
        <figure>
          <Lines />
          <figcaption className="mt-6 grid gap-x-8 gap-y-4 sm:grid-cols-2">
            <p className="flex items-start gap-2">
              <HexMark state="settled" className="mt-1 h-4 w-4" label="Filled in" />
              <span>
                <strong className="font-semibold">{RESULT.right} filled in correctly</strong>, {RESULT.wrong} wrong
              </span>
            </p>
            <p className="flex items-start gap-2">
              <HexMark state="open" className="mt-1 h-4 w-4" label="Left open" />
              <span>
                <strong className="font-semibold">{RESULT.rightlyOpen + RESULT.leftThoughClear} left for a person</strong>. {RESULT.rightlyOpen} were unclear on purpose,{' '}
                {RESULT.leftThoughClear} it could have known.
              </span>
            </p>
          </figcaption>
        </figure>
      </section>

      <section id="erp" className="scroll-mt-6 bg-slate-100">
        <div className="site grid items-center gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)] lg:py-28">
          <div>
            <h2 className="site-h2">Keep the ERP you have</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">Here is how far each connection is.</p>
            <dl className="mt-8 divide-y divide-slate-300 border-y border-slate-300">
              <Erp name="Odoo 18 and 19" state="Tested on the real program">
                Reads items, customers and their prices, and your invoices, bills and orders if you turn that on. Writes quotes and sales orders.
              </Erp>
              <Erp name="QuickBooks Desktop" state="Built, waiting for its first company">
                Tested against the published rules of the connection, not yet on a company’s own file. We would set up the first one together with you.
              </Erp>
              <Erp name="Any other ERP" state="Works with files">
                Load items, customers and prices from spreadsheets, and save approved quotes to a file your ERP can take in.
              </Erp>
            </dl>
          </div>
          <Photo
            name="shelves"
            width={880}
            height={1099}
            widths={[560, 880]}
            sizes="(min-width: 1024px) 34vw, 100vw"
            alt="Shelves of galvanized pipe fittings in a parts room"
            className="aspect-3/2 w-full rounded-xl object-cover lg:aspect-4/5"
          />
        </div>
      </section>

      <section className="site py-20 lg:py-28">
        <div className="grid gap-x-20 gap-y-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:items-end">
          <h2 className="site-h2">It also finds money your records say you are losing</h2>
          <p className="max-w-prose text-lg leading-relaxed text-slate-700">
            Turn it on, and after every update Counterdesk compares your invoices, supplier bills and orders. Each finding shows the documents behind it, so you can check
            it yourself.
          </p>
        </div>
        <img
          src="/site/money-1680.webp"
          srcSet="/site/money-840.webp 840w, /site/money-1680.webp 1680w"
          sizes="(min-width: 1280px) 1150px, 100vw"
          width={1680}
          height={1008}
          loading="lazy"
          decoding="async"
          alt="The Money page lists findings such as bills entered twice, each with its amount. Beside it the assistant has a change ready to confirm."
          className="mt-12 w-full rounded-xl border border-slate-300 max-sm:hidden"
        />
        <ul className="mt-10 grid gap-x-12 gap-y-6 sm:grid-cols-3">
          {LOSSES.map(([name, what]) => (
            <li key={name}>
              <h3 className="text-lg font-semibold">{name}</h3>
              <p className="mt-1 leading-relaxed text-slate-700">{what}</p>
            </li>
          ))}
        </ul>
        <p className="mt-10 max-w-prose text-slate-600">
          The picture shows our made-up company. We hid {PLANTED.cases} such cases and {PLANTED.deadStock} items nobody buys in its books, in Odoo. The checks found all of
          them and nothing else. No real company has run them yet.
        </p>
      </section>

      <section id="questions" className="site grid scroll-mt-6 gap-x-20 gap-y-8 py-20 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:py-28">
        <div>
          <h2 className="site-h2">Questions</h2>
          <p className="mt-4 text-slate-700">
            Who can see your prices, and what an AI provider gets, is on the{' '}
            <a href="/security" className="link underline">
              security page
            </a>
            . What a plan holds is on the{' '}
            <a href="/pricing" className="link underline">
              price list
            </a>
            .
          </p>
        </div>
        <div className="divide-y divide-slate-200 border-y border-slate-200">
          {QUESTIONS.map(([q, a]) => (
            <details key={q} className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-semibold [&::-webkit-details-marker]:hidden">
                {q}
                <svg viewBox="0 0 16 16" aria-hidden="true" className="h-4 w-4 shrink-0 text-blue-700 transition-transform group-open:rotate-45">
                  <path d="M8 2v12M2 8h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </summary>
              <p className="max-w-prose pb-5 leading-relaxed text-slate-700">{a}</p>
            </details>
          ))}
        </div>
      </section>

      <section id="pilot" className="rail scroll-mt-6 bg-blue-900 text-white">
        <div className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-2 lg:py-28">
          <div className="flex flex-col">
            <h2 className="site-h2">Try it on your own requests</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-blue-100">
              Bring 20 to 50 old requests and the quotes you sent for them. We load your items, run the requests, and go through the result with you line by line: where
              it agreed with you, where it asked, and where it was wrong.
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

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-4">
      <span aria-hidden="true" className="wide w-6 shrink-0 text-2xl font-semibold leading-8 text-blue-600">
        {n}
      </span>
      <div>
        <h3 className="text-lg font-semibold leading-8">{title}</h3>
        <p className="mt-1 max-w-prose leading-relaxed text-slate-700">{children}</p>
      </div>
    </li>
  );
}

function Erp({ name, state, children }: { name: string; state: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-1 py-5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <dt className="text-lg font-semibold">{name}</dt>
      <dd>
        <p className="font-medium">{state}</p>
        <p className="mt-1 text-slate-700">{children}</p>
      </dd>
    </div>
  );
}

/** Every line of the test as a bolt head: solid when it was filled in, a hole when it was left open. */
function Lines() {
  const PER_ROW = 24;
  const open = LINES - RESULT.right;
  const rows = LINES / PER_ROW;
  return (
    <svg viewBox={`0 0 ${PER_ROW * 20} ${rows * 20}`} role="img" aria-label={`${RESULT.right} of ${LINES} lines filled in, ${open} left open`} className="w-full">
      <defs>
        <path id="head" d="M8 1.5 13.6 4.8v6.4L8 14.5l-5.6-3.3V4.8z" />
      </defs>
      {Array.from({ length: LINES }, (_, i) => {
        const at = { x: (i % PER_ROW) * 20 + 2, y: Math.floor(i / PER_ROW) * 20 + 2 };
        return i < RESULT.right ? (
          <use key={i} href="#head" {...at} fill="var(--color-emerald-600)" />
        ) : (
          <g key={i} transform={`translate(${at.x} ${at.y})`}>
            <use href="#head" fill="var(--color-amber-300)" stroke="var(--color-slate-900)" strokeWidth="1.5" strokeLinejoin="round" />
            <circle cx="8" cy="8" r="2.4" fill="white" stroke="var(--color-slate-900)" strokeWidth="1.5" />
          </g>
        );
      })}
    </svg>
  );
}
