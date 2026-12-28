import React, { useState } from 'react';
import { PAST_QUOTES, PLANS, PLAN_GRACE_DAYS, YEARLY_MONTHS_PAID, cheapestPlan, type PlanId } from '@cd/contracts/plans';
import { Frame } from './Frame';

const dollars = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0 })}`;
const MONTHLY: PlanId[] = ['lite', 'starter', 'growth', 'scale'];
const { pilot } = PLANS;

/** Every number here comes from the price list the product itself uses. */
export function PricingPage() {
  const [text, setText] = useState('400');
  const requests = Math.max(0, Math.round(Number(text) || 0));
  const best = cheapestPlan(requests);
  return (
    <Frame>
      <div className="site pb-16 pt-14 lg:pt-20">
        <div className="grid gap-x-20 gap-y-8 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] lg:items-end">
          <div>
            <h1 className="site-h1">Priced by request, not by user</h1>
            <p className="mt-5 max-w-prose text-lg leading-relaxed text-slate-700">
              Every plan includes every feature and unlimited users. Plans differ only in the number of quote requests per month.
            </p>
          </div>
          <div className="rounded-xl bg-blue-50 p-6">
            <label htmlFor="requests" className="block font-semibold">
              How many quote requests do you get per month?
            </label>
            <input
              id="requests"
              type="number"
              inputMode="numeric"
              min={0}
              max={100000}
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="field mt-2 min-h-11 max-w-40 text-lg! font-semibold tabular-nums"
            />
            <p aria-live="polite" className="mt-4 min-h-14 leading-relaxed">
              {best.monthly === null ? (
                <>That is more than the list covers. We agree a price with you.</>
              ) : (
                <>
                  <strong className="font-semibold">
                    {PLANS[best.id].name}, {dollars(best.monthly)} a month
                  </strong>
                  {best.extra > 0 && `, with ${best.extra.toLocaleString('en-US')} requests above the plan`}.
                </>
              )}
            </p>
          </div>
        </div>

        <div className="mt-14">
          <table className="w-full border-y border-slate-300 text-left tabular-nums">
            <caption className="sr-only">Plans by the number of requests</caption>
            <thead className="text-sm text-slate-600">
              <tr className="border-b border-slate-300">
                <th className="py-3 pl-3 pr-6 font-medium">Plan</th>
                <th className="hidden py-3 pr-6 text-right font-medium md:table-cell">Requests per month</th>
                <th className="py-3 pr-3 text-right font-medium md:pr-6">Price per month</th>
                <th className="hidden py-3 pr-6 text-right font-medium md:table-cell">Each additional request</th>
                <th className="hidden py-3 pr-3 text-right font-medium md:table-cell">Billed annually</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-lg">
              {MONTHLY.map((id) => {
                const p = PLANS[id];
                const chosen = id === best.id && requests > 0;
                return (
                  <tr key={id} className={chosen ? 'bg-blue-50' : ''}>
                    <th scope="row" className="py-5 pl-3 pr-6 font-normal">
                      <span className="wide block font-semibold">{p.name}</span>
                      <span className="text-base text-slate-600">{p.for}</span>
                      {/* A phone has room for the price only, so the rest of the row stands here. */}
                      {p.monthly !== null && (
                        <span className="mt-2 block text-base text-slate-600 md:hidden">
                          {p.requests!.toLocaleString('en-US')} requests a month, then {dollars(p.extra)} each. {dollars(p.monthly * YEARLY_MONTHS_PAID)} paid by the year.
                        </span>
                      )}
                    </th>
                    <td className="hidden py-5 pr-6 text-right md:table-cell">{p.requests === null ? 'Contact us' : p.requests.toLocaleString('en-US')}</td>
                    <td className="py-5 pr-3 text-right align-top font-semibold md:pr-6 md:align-middle">{p.monthly === null ? 'Contact us' : dollars(p.monthly)}</td>
                    <td className="hidden py-5 pr-6 text-right md:table-cell">{p.monthly === null ? '' : dollars(p.extra)}</td>
                    <td className="hidden py-5 pr-3 text-right md:table-cell">{p.monthly === null ? '' : dollars(p.monthly * YEARLY_MONTHS_PAID)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-4 max-w-prose text-slate-600">Prices are in US dollars, without sales tax. Paying by the year costs as much as {YEARLY_MONTHS_PAID} months.</p>
      </div>

      <section className="rail bg-blue-900 text-white">
        <div className="site grid items-center gap-x-20 gap-y-8 py-16 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)] lg:py-20">
          <div>
            <h2 className="site-h2">Start with a pilot for {dollars(pilot.once!)}</h2>
            <p className="mt-4 max-w-prose text-lg leading-relaxed text-blue-100">
              You pay once and get {pilot.days} days and {pilot.requests} requests. We load your items and run your old requests first, so you see the score on your own work. If you
              go on, the {dollars(pilot.once!)} comes off your first bill. If you don’t, it just ends.
            </p>
          </div>
          <a href="/#pilot" className="site-btn site-btn-white justify-self-start lg:justify-self-end">
            Request a pilot
          </a>
        </div>
      </section>

      <section className="site grid gap-x-20 gap-y-8 py-16 lg:grid-cols-[minmax(0,4fr)_minmax(0,7fr)] lg:py-24">
        <h2 className="site-h2">How it is counted</h2>
        <dl className="divide-y divide-slate-200 border-y border-slate-200">
          <Rule name="What is a request?">
            An email or an upload that Counterdesk drafts a quote for, with up to 50 lines. A longer one counts once for every 50 lines. Mail that is not a request, copies
            and reading something again are free.
          </Rule>
          <Rule name="What if we go above the plan?">They are read as usual and go on your next bill, at the price in the list. A daily limit far above normal use protects you from a flood of mail: requests above it wait, a day at most.</Rule>
          <Rule name="What is in every plan?">
            As many people as you like, the connection to your ERP, quotes and order pages for your buyers, supplier quotes, approvals, reporting, exception reports and the assistant.
          </Rule>
          <Rule name="Can it learn from our old quotes?">
            Yes. Every plan includes loading {PAST_QUOTES.included.toLocaleString('en-US')} lines of past quotes yourself. If you want us to do it, we put your old quotes in order, load up to{' '}
            {PAST_QUOTES.setup.lines.toLocaleString('en-US')} lines and go through the test result with you, for {dollars(PAST_QUOTES.setup.once)} once.
          </Rule>
          <Rule name="What happens when we stop?">
            Everything works for {PLAN_GRACE_DAYS} days after a pilot ends or a payment fails. After that you can still sign in, look at all of it and download it. An admin can
            have it deleted.
          </Rule>
        </dl>
      </section>
    </Frame>
  );
}

function Rule({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-1 py-5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <dt className="text-lg font-semibold">{name}</dt>
      <dd className="leading-relaxed text-slate-700">{children}</dd>
    </div>
  );
}
