import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { PLANS, type PlanId, type PlanState } from '@cd/contracts';
import { apiFetch } from '../api/client';
import { EmptyState, Loading, Meter, PageHeader, SectionCard } from '../components/ui';
import { formatDate, formatMoney } from '../lib/format';

interface Plan {
  plan: PlanId;
  name: string;
  status: string;
  state: PlanState;
  endsAt: string | null;
  locksAt: string | null;
  included: number;
  used: number;
  extra: number;
  extraCharge: number;
  lastMonth: { extra: number; extraCharge: number } | null;
  monthlyPrice: number | null;
  support: string | null;
}

/** The end of a plan is a day, wherever the reader is. */
const day = (iso: string | null) => formatDate(iso?.slice(0, 10));

function standing(p: Plan): string {
  const name = p.plan === 'pilot' ? 'pilot' : 'plan';
  if (p.state === 'ended') return `It has ended. You can look at everything and download it. New emails are kept, and read once the ${name} runs again.`;
  if (p.state === 'overdue') {
    const why = p.status === 'grace' || p.status === 'past_due' ? 'Your last payment did not go through.' : `It ended on ${day(p.endsAt)}.`;
    return `${why} Everything keeps working until ${day(p.locksAt)}.`;
  }
  if (!p.endsAt) return 'It runs without an end date.';
  if (p.status === 'cancelled') return `It stops on ${day(p.endsAt)}.`;
  return p.plan === 'pilot' ? `It runs until ${day(p.endsAt)}.` : `It is paid until ${day(p.endsAt)}.`;
}

export function PlanPage() {
  const { data: p, error, refetch } = useQuery({ queryKey: ['billing'], queryFn: () => apiFetch<Plan>('/v1/billing') });
  if (!p)
    return (
      <>
        <PageHeader title="Plan" />
        <div className="page">
          {error ? (
            <EmptyState
              title="Your plan could not be loaded"
              action={
                <button type="button" className="btn" onClick={() => void refetch()}>
                  Try again
                </button>
              }
            />
          ) : (
            <Loading what="plan" />
          )}
        </div>
      </>
    );
  const pilot = p.plan === 'pilot';
  const perExtra = PLANS[p.plan]?.extra ?? 0;
  return (
    <>
      <PageHeader title="Plan" />
      <div className="page grid max-w-4xl! items-start gap-5 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <SectionCard>
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 pt-2">
            <h2 className="wide text-2xl font-semibold">{p.name}</h2>
            {p.monthlyPrice !== null && <p className="tabular-nums">{formatMoney(p.monthlyPrice)} a month</p>}
          </div>
          <p className="mt-1 text-slate-700">{standing(p)}</p>
          <p className="mb-2 mt-6">
            <strong className="font-semibold tabular-nums">{p.used.toLocaleString()}</strong> of {p.included.toLocaleString()} requests used {pilot ? 'in your pilot' : 'this month'}
          </p>
          <Meter label="Requests used" value={(p.used / Math.max(1, p.included)) * 100} warn={p.used >= p.included * 0.8} />
          {p.state !== 'ended' && <p className="mt-2 text-slate-600">
            {p.extra > 0 && p.extraCharge > 0
              ? `${p.extra.toLocaleString()} above your plan, which adds ${formatMoney(p.extraCharge)} this month. Nothing stops.`
              : perExtra > 0
                ? `Nothing stops when they are used up. Each further request costs ${formatMoney(perExtra)}.`
                : 'Nothing stops when they are used up, and nothing is charged for more.'}
          </p>}
          {p.lastMonth && (
            <p className="mt-2 text-slate-600">
              Last month you had {p.lastMonth.extra.toLocaleString()} above your plan. That adds {formatMoney(p.lastMonth.extraCharge)} to your next bill.
            </p>
          )}
        </SectionCard>
        <div className="space-y-5">
          <SectionCard title="Change your plan">
            <p className="text-slate-700">
              {p.support ? (
                <>
                  Write to{' '}
                  <a className="link underline" href={`mailto:${p.support}`}>
                    {p.support}
                  </a>{' '}
                  to go on, move to another plan or stop.
                </>
              ) : (
                'Answer any email you had from us to go on, move to another plan or stop.'
              )}{' '}
              The prices are on the{' '}
              <a className="link underline" href="/pricing">
                price list
              </a>
              .
            </p>
          </SectionCard>
          <SectionCard title="What counts as a request">
            <p className="text-slate-700">
              An email or upload that Counterdesk drafts a quote for, up to 50 lines. A longer one counts once for every 50 lines. Reading it again, copies and mail that is not a request do not count.
            </p>
          </SectionCard>
        </div>
      </div>
    </>
  );
}
