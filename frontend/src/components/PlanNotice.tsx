import React from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { formatDate } from '../lib/format';

/** Tells an admin in time that the plan runs out, and everybody why nothing can be changed once it has. */
export function PlanNotice() {
  const { session, can } = useAuth();
  const plan = session?.plan;
  if (!plan || plan.state === 'running') return null;
  const admin = can('admin:billing');
  if (plan.state !== 'ended' && !admin) return null;
  const name = plan.id === 'pilot' ? 'pilot' : 'plan';
  const text = {
    ending: `Your ${name} ends on ${formatDate(plan.endsAt?.slice(0, 10))}.`,
    overdue: `${plan.unpaid ? 'Your last payment did not go through' : `Your ${name} is over`}. Everything keeps working until ${formatDate(plan.locksAt?.slice(0, 10))}.`,
    ended: `Your company’s ${name} has ended. You can look at everything and download it, and new emails are kept.`,
  }[plan.state];
  return (
    <div role={plan.state === 'ended' ? 'alert' : 'status'} className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-amber-300 px-4 py-2.5 text-sm text-slate-900">
      <span className="grow basis-72">{text}</span>
      {admin ? (
        <Link to="/plan" className="rounded font-semibold underline">
          See your plan
        </Link>
      ) : (
        <span>An admin can sort this out.</span>
      )}
    </div>
  );
}
