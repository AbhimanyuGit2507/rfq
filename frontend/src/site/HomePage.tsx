import React, { useState } from 'react';
import { HexMark } from '../components/HexMark';
import { PLANS } from '@cd/contracts/plans';
import { Frame, Photo } from './Frame';
import { PilotForm } from './PilotForm';
import { ANY, fasteners, LIKE_THIS, STOPPED, TRADES } from './trades';
import type { Example } from './trades/trade';
import { Stops } from './IndustryPage';
import { TryIt } from './TryIt';

const EXAMPLES: readonly Example[] = [...ANY, fasteners];

/** 60 requests to the made-up company, written to Odoo 18 and to Odoo 19 with the same result. */
const RESULT = { right: 285, rightlyOpen: 68, leftThoughClear: 7, wrong: 0 };
const LINES = RESULT.right + RESULT.rightlyOpen + RESULT.leftThoughClear;

const QUESTIONS = [
  ['Does it send anything on its own?', 'No. A person approves every quote before it can go out. If a price is below the margin you set, a manager has to approve it as well.'],
  [
    'What if it picks the wrong item?',
    'It fills in a line only when every size, number and word the buyer wrote is accounted for on one item, and shows you why. You see the buyer’s own words beside every line and can change any of them before you approve.',
  ],
  [
    'Can I ask it questions?',
    'Yes. The built-in assistant looks up your quotes, customers, items and ERP records, links what it found, and marks a number it cannot trace. It can prepare a change, such as a new reminder, and nothing happens until you confirm it.',
  ],
  ['Do we have to replace our ERP?', 'No. Your items, customers and prices stay where they are. Counterdesk reads them and writes back the quote or the order.'],
  [
    'Does it work for what we sell?',
    'If you sell from a list of items, yes. It needs a name for each item and works better with sizes, colors and pack counts in that name. It is not made for goods that are designed or configured for each order, and it does not read drawings.',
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
                Whatever you sell from a list of items, Counterdesk finds what the buyer means, prices it for that customer, and asks you about any line it isn’t sure of.
              </p>
              <a href="#pilot" className="site-btn site-btn-white mt-5 sm:hidden">
                Request a pilot
              </a>
            </div>
          </div>
          <div className="mt-10 lg:mt-14">
            <PickedDemo />
          </div>
        </div>
      </div>

      <section className="site grid items-center gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,6fr)_minmax(0,7fr)] lg:py-28">
        <Photo
          name="carton"
          width={960}
          height={640}
          sizes="(min-width: 1024px) 40vw, 100vw"
          alt="A shipping carton printed with PO number, item number and description"
          className="aspect-3/2 w-full rounded-xl object-cover lg:aspect-4/5 lg:object-right"
        />
        <div>
          <h2 className="site-h2">It asks before it guesses</h2>
          <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
            A wrong item costs more than a question. AI says which item it thinks is meant. Then a fixed check goes through every word and number the buyer wrote. If
            one of them isn’t on that item, the line stays blank until somebody at your company answers.
          </p>
          <div className="mt-8">
            <Stops stops={STOPPED} />
          </div>
        </div>
      </section>

      <section id="products" className="scroll-mt-6 border-t border-slate-200">
        <div className="site grid gap-x-20 gap-y-8 py-20 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:py-28">
          <div>
            <h2 className="site-h2">It works from your own item list</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
              Connect your ERP or load a spreadsheet. Nobody has to describe your products first, and one list can hold gloves, pumps and printer paper.
            </p>
            <p className="mt-4 max-w-prose text-slate-700">Some trades write sizes in a shorthand of their own. For three of them there are extra rules you can switch on.</p>
          </div>
          <div>
            <table className="w-full border-y border-slate-200 text-left max-sm:block">
              <thead className="text-sm text-slate-600 max-sm:sr-only">
                <tr className="border-b border-slate-200">
                  <th className="w-2/5 py-3 pr-6 font-medium">The buyer writes</th>
                  <th className="w-2/5 py-3 pr-6 font-medium">Your item list has</th>
                  <th className="py-3 font-medium">What happens</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 max-sm:block">
                {LIKE_THIS.map((l) => (
                  <tr key={l.wrote} className="align-top max-sm:block max-sm:py-4">
                    <td className="py-4 pr-6 max-sm:block max-sm:py-0">“{l.wrote}”</td>
                    <td className="py-4 pr-6 font-semibold max-sm:block max-sm:py-0 max-sm:pt-1">{l.item}</td>
                    <td className="py-4 max-sm:block max-sm:py-0 max-sm:pt-1">
                      <span className="flex items-start gap-2">
                        <HexMark state={l.asks ? 'open' : 'settled'} className="mt-0.5 h-5 w-5" />
                        {l.asks ? 'Asks you' : 'Filled in'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-6 max-w-prose text-slate-700">
              “FLTR” can be checked letter by letter. That a can liner is a trash liner is only the AI’s opinion, so you confirm it. When that customer writes the same line
              again, it is filled in.
            </p>
            <p className="mt-4 text-slate-700">
              Extra rules:{' '}
              {TRADES.map((t, i) => (
                <React.Fragment key={t.path}>
                  {i > 0 && (i === TRADES.length - 1 ? ' and ' : ', ')}
                  <a href={t.path} className="link underline">
                    {t.name}
                  </a>
                </React.Fragment>
              ))}
              .
            </p>
          </div>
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
              alt="Counterdesk with a buyer’s email on the left. On the right the two of its six lines that need an answer, each with the items it may be."
              className="w-full rounded-xl border border-slate-300"
            />
            <ol className="site-steps">
              <Step n={1} title="The request arrives">
                Your quotes mailbox passes the email on. Counterdesk reads it, along with any spreadsheet, PDF or scan attached to it.
              </Step>
              <Step n={2} title="Clear lines are filled in">
                Each one shows the item, that customer’s price and the reason it was picked.
              </Step>
              <Step n={3} title="You resolve the rest">
                Open lines come first, with the likely items under them. Press a key to choose. Prices below your margin go to a manager.
              </Step>
            </ol>
          </div>
          <div className="mt-16 grid items-center gap-x-16 gap-y-10 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]">
            <ol start={4} className="site-steps max-lg:order-1">
              <Step n={4} title="The buyer accepts online">
                They get your quote as a PDF and as a page under your name, and can accept it or ask a question from a phone.
              </Step>
              <Step n={5} title="The order is in your ERP">
                Counterdesk writes the quote and the order once, then compares the total your ERP saved with the one you approved.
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
          </div>
        </div>
      </section>

      <section className="site grid gap-x-20 gap-y-10 py-20 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] lg:py-28">
        <div>
          <h2 className="site-h2">What our tests showed</h2>
          <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">
            We made up a fastener company, put it into Odoo, and sent it 60 requests with {LINES} lines. None was filled in wrong, and every quote in Odoo matched ours.
          </p>
          <p className="mt-4 max-w-prose text-slate-700">
            With mixed goods it asks more often. In a separate test of the matching, on 221 lines written from a public purchasing list, it filled in 59 and left 162 for a
            person. Two of the 59 got a similar item, not the one we had in mind.
          </p>
          <p className="mt-4 max-w-prose text-slate-700">
            Your buyers write differently from our tests. In a pilot we run it on your own old requests first, and you see the score before you rely on it.
          </p>
        </div>
        <figure>
          <p className="mb-4 font-semibold">The {LINES} fastener lines</p>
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
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-slate-700">Where each connection stands today.</p>
            <dl className="mt-8 divide-y divide-slate-300 border-y border-slate-300">
              <Erp name="Odoo 18 and 19" state="Tested on our own Odoo servers">
                Reads items, customers and their prices, and your invoices, bills and orders if you turn that on. Writes quotes and sales orders.
              </Erp>
              <Erp name="QuickBooks Desktop" state="Built, not yet used by a customer">
                Tested against the published rules of the connection, not yet on a company’s own file. We would set up the first one together with you.
              </Erp>
              <Erp name="Any other ERP" state="File import and export">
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

      <section className="site grid gap-x-20 gap-y-8 py-16 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:py-20">
        <h2 className="site-h2">Also in every plan</h2>
        <dl className="grid gap-x-12 gap-y-8 sm:grid-cols-2">
          <div>
            <dt className="text-lg font-semibold">Learning from your quotes</dt>
            <dd className="mt-1 leading-relaxed text-slate-700">
              Every approved quote teaches it which item your buyers mean, and you can load old quotes too. It tests itself on them and fills in lines from what it learned only
              after it passes and you allow it. Nothing it learns is used for another company.
            </dd>
          </div>
          <div>
            <dt className="text-lg font-semibold">Supplier quotes</dt>
            <dd className="mt-1 leading-relaxed text-slate-700">
              Ask your suppliers for the price of items you do not stock, compare their answers and put the cost on your quote.
            </dd>
          </div>
          <div>
            <dt className="text-lg font-semibold">Exception reports</dt>
            <dd className="mt-1 leading-relaxed text-slate-700">
              Duplicate bills, bill prices above PO, sales below cost, past-due invoices, dead stock and more, from the records in QuickBooks Desktop or Odoo. Each
              exception lists the documents behind it. Tested on a sample company so far, not on a customer’s records.
            </dd>
          </div>
          <div>
            <dt className="text-lg font-semibold">Assistant</dt>
            <dd className="mt-1 leading-relaxed text-slate-700">
              Ask about quotes, customers, stock or invoices in plain English. It answers from your records, links them, and changes something only after you confirm.
            </dd>
          </div>
        </dl>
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

/** The same demo for different goods. Changing them starts over with another email. */
function PickedDemo() {
  const [example, setExample] = useState(EXAMPLES[0]!);
  return (
    <>
      <fieldset className="mb-5 flex flex-wrap gap-2">
        <legend className="sr-only">Goods in the example</legend>
        {EXAMPLES.map((e) => (
          <label key={e.name} className="cursor-pointer rounded-lg border border-blue-300 px-4 py-2 font-medium has-checked:border-white has-checked:bg-white has-checked:text-blue-900 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-amber-300">
            <input type="radio" name="example" className="sr-only" checked={e === example} onChange={() => setExample(e)} />
            {e.name[0]!.toUpperCase() + e.name.slice(1)}
          </label>
        ))}
      </fieldset>
      <TryIt key={example.name} example={example} />
    </>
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
