import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { PAST_QUOTES, PLANS, PLAN_IDS, ROLE_WORDS, YEARLY_MONTHS_PAID, planName, type PlanId, type UserRole } from '@cd/contracts';
import { ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { DataTable, EmptyState, Loading, Meter, PageHeader, SectionCard, StatusBadge } from '../components/ui';
import { formatDate, formatDateTime, formatMoney } from '../lib/format';
import { type Person, type WorkspaceDetail, call, dayOf, eventDetail, eventName } from './data';
import { Field, StandingBadge, useAct } from './parts';

const SETUP: Record<string, string> = {
  company: 'Company details',
  catalog: 'Items and prices',
  request: 'First request read',
  customers: 'Customers',
  margin: 'Approval rules',
  team: 'Team invited',
  email: 'Buyers’ mail arrives',
  quote: 'First quote sent',
};
const PRODUCTS: Record<string, string> = { general: 'Any products', fasteners: 'Fasteners', pvf: 'Pipe, valves and fittings', electrical: 'Electrical and wire' };
type Asking = 'plan' | 'paid' | 'pause' | 'delete' | null;

export function CustomerPage() {
  const { id = '' } = useParams();
  const { data: w, error, refetch } = useQuery({
    queryKey: ['operator', 'workspace', id],
    queryFn: () => call<WorkspaceDetail>(`/workspaces/${id}`),
    retry: (n, err) => n < 2 && !(err instanceof ApiError && err.status === 404),
  });
  const [asking, setAsking] = useState<Asking>(null);
  const done = () => setAsking(null);
  const resume = useAct(() => call(`/workspaces/${id}/resume`, 'POST'), 'They can work again');
  const keep = useAct(() => call(`/workspaces/${id}/deletion`, 'DELETE'), 'The workspace stays');

  if (error && !w)
    return (
      <div className="page pt-8">
        <EmptyState
          title={error instanceof ApiError && error.status === 404 ? 'There is no such customer' : 'This customer could not be loaded'}
          action={
            <>
              <button type="button" className="btn mr-2" onClick={() => void refetch()}>
                Try again
              </button>
              <Link to="/super-admin" className="btn btn-primary">
                All customers
              </Link>
            </>
          }
        />
      </div>
    );
  if (!w)
    return (
      <div className="page pt-8">
        <Loading what="customer" />
      </div>
    );

  return (
    <>
      <div className="-mb-3 px-4 pt-5 sm:px-8">
        <Link to="/super-admin" className="link">
          All customers
        </Link>
      </div>
      <PageHeader
        title={w.name}
        subtitle={`Customer since ${formatDate(w.createdAt)}${w.products ? `. ${PRODUCTS[w.products] ?? w.products}` : ''}`}
        actions={
          <>
            <StandingBadge w={{ ...w, people: w.people.length }} />
            {w.suspended ? (
              <button type="button" className="btn btn-primary" disabled={resume.isPending} onClick={() => resume.mutate()}>
                Let them work again
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => setAsking('pause')}>
                Pause
              </button>
            )}
          </>
        }
      />
      {w.deleteAfter && (
        <div role="alert" className="mx-4 mb-5 flex flex-wrap items-center gap-3 rounded-lg bg-red-700 px-4 py-2.5 text-white sm:mx-8">
          <span className="flex-1">Everything of this customer will be deleted on {formatDate(w.deleteAfter)}.</span>
          <button type="button" className="btn border-white" disabled={keep.isPending} onClick={() => keep.mutate()}>
            Keep it
          </button>
        </div>
      )}
      <div className="page grid items-start gap-5 lg:grid-cols-3">
        <div className="min-w-0 space-y-5 lg:col-span-2">
          <PlanCard w={w} onAsk={setAsking} />
          <PeopleCard w={w} />
          <WorkCard w={w} />
        </div>
        <div className="min-w-0 space-y-5">
          <NoteCard key={w.id} w={w} />
          <PastQuotesCard key={`${w.id}-${w.pastLines}`} w={w} />
          <SectionCard title={`Setup, ${w.setupDone} of ${w.setupTotal} done`}>
            <ul className="space-y-1.5">
              {w.setup.map((s) => (
                <li key={s.id} className="flex justify-between gap-4">
                  <span className={s.done ? '' : 'text-slate-600'}>{SETUP[s.id] ?? s.id}</span>
                  <span className={s.done ? 'text-emerald-700' : 'text-slate-600'}>{s.done ? 'Done' : 'Open'}</span>
                </li>
              ))}
            </ul>
          </SectionCard>
          <SectionCard title="Activity">
            {w.activity.length === 0 ? (
              <p className="text-slate-600">Nothing yet.</p>
            ) : (
              <ul className="max-h-96 space-y-2.5 overflow-y-auto" tabIndex={0} aria-label="What we did">
                {w.activity.map((e) => (
                  <li key={e.id}>
                    <span className="block font-medium">{[eventName(e.action), eventDetail(e)].filter(Boolean).join(', ')}</span>
                    <span className="text-xs text-slate-600">
                      {e.by ?? 'Somebody'}, {formatDateTime(e.at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          {!w.deleteAfter && (
            <SectionCard title="Delete this customer">
              <p className="mb-3 text-slate-600">For when they leave and ask for it. There are 30 days to change your mind.</p>
              <button type="button" className="btn text-red-700" onClick={() => setAsking('delete')}>
                Delete everything
              </button>
            </SectionCard>
          )}
        </div>
      </div>
      <Modal open={asking === 'plan'} onClose={done} title="Change the plan" maxWidthClass="max-w-xl">
        {asking === 'plan' && <PlanForm w={w} onDone={done} />}
      </Modal>
      <Modal open={asking === 'paid'} onClose={done} title="Paid until">
        {asking === 'paid' && <PaidForm w={w} onDone={done} />}
      </Modal>
      <Modal open={asking === 'pause'} onClose={done} title={`Pause ${w.name}`}>
        {asking === 'pause' && (
          <NameForm
            w={w}
            path="suspend"
            method="POST"
            text="Nobody there can sign in, and their buyers’ mail is kept and read when you let them back in. Nothing is deleted. For a late payment you need not do this: the plan stops by itself."
            button="Pause"
            said="Paused"
            onDone={done}
          />
        )}
      </Modal>
      <Modal open={asking === 'delete'} onClose={done} title={`Delete ${w.name}`}>
        {asking === 'delete' && (
          <NameForm
            w={w}
            path="deletion"
            method="POST"
            text="All requests, quotes, prices and people of this customer are deleted for good in 30 days. Until then they see a notice, and they or you can stop it."
            button="Delete in 30 days"
            said="It will be deleted in 30 days"
            onDone={done}
          />
        )}
      </Modal>
    </>
  );
}

function PlanCard({ w, onAsk }: { w: WorkspaceDetail; onAsk: (a: Asking) => void }) {
  const most = Math.max(w.included, ...w.months.map((m) => m.requests), 1);
  const facts: Array<[string, string]> = [
    ['Price', w.monthlyPrice === null ? (w.plan === 'pilot' ? 'Paid once' : 'Not set') : `${formatMoney(w.monthlyPrice)} a month`],
    [w.status === 'cancelled' ? 'Stops on' : 'Runs until', w.endsAt ? dayOf(w.endsAt) : 'No end'],
    ['AI cost, last 30 days', formatMoney(w.aiCost30Days)],
    ['Stripe customer', w.billingCustomer ?? 'Not linked'],
  ];
  if (w.extra > 0) facts.splice(1, 0, ['Extra this month', `${w.extra.toLocaleString()}, ${formatMoney(w.extraCharge)}`]);
  if (w.lastMonth) facts.splice(1, 0, ['Last month’s extra, to bill', `${w.lastMonth.extra.toLocaleString()}, ${formatMoney(w.lastMonth.extraCharge)}`]);
  if (w.state === 'overdue' && w.locksAt) facts.splice(2, 0, ['Look only from', dayOf(w.locksAt)]);
  return (
    <SectionCard
      title={w.planName}
      action={
        <div className="flex gap-2">
          <button type="button" className="btn" onClick={() => onAsk('paid')}>
            {w.plan === 'pilot' ? 'More time' : 'Mark as paid'}
          </button>
          <button type="button" className="btn" onClick={() => onAsk('plan')}>
            Change
          </button>
        </div>
      }
    >
      <p className="mb-2">
        {w.used.toLocaleString()} of {w.included.toLocaleString()} requests used {w.plan === 'pilot' ? 'in all' : 'this month'}
      </p>
      <Meter label="Requests used" value={(w.used / Math.max(1, w.included)) * 100} warn={w.used >= w.included * 0.8} />
      <dl className="mt-4 grid gap-x-8 gap-y-2 sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4">
            <dt className="text-slate-600">{k}</dt>
            <dd className="text-right font-medium tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
      {w.months.length > 1 && (
        <table className="mt-5 w-full text-sm">
          <caption className="pb-1.5 text-left font-medium">Requests by month</caption>
          <tbody>
            {w.months.map((m) => (
              <tr key={m.month}>
                <th scope="row" className="w-20 py-0.5 text-left font-normal text-slate-600">
                  {new Date(`${m.month}-15T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}
                </th>
                <td className="px-3">
                  <div aria-hidden="true" className="h-3 rounded-r bg-blue-600" style={{ width: `${(m.requests / most) * 100}%`, minWidth: m.requests ? 3 : 0 }} />
                </td>
                <td className="w-14 text-right tabular-nums">{m.requests.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </SectionCard>
  );
}

function PeopleCard({ w }: { w: WorkspaceDetail }) {
  const [helping, setHelping] = useState<Person | null>(null);
  return (
    <div>
      <h2 className="mb-2 font-semibold">People</h2>
      <DataTable label="People">
        <thead>
          <tr>
            <th>Name</th>
            <th>Role</th>
            <th>State</th>
            <th>Last used</th>
            <th>
              <span className="sr-only">Help</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {w.people.map((p) => (
            <tr key={p.id}>
              <td>
                <span className="block font-medium">{p.name}</span>
                <span className="text-xs text-slate-600">{p.email}</span>
              </td>
              <td>{ROLE_WORDS[p.role as UserRole]?.name ?? p.role}</td>
              <td>
                <StatusBadge value={p.status} />
              </td>
              <td className="whitespace-nowrap">{p.lastActiveAt ? formatDate(p.lastActiveAt) : 'Never'}</td>
              <td className="text-right">
                <button type="button" className="btn whitespace-nowrap" aria-label={`Help ${p.name} sign in`} onClick={() => setHelping(p)}>
                  Help sign in
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </DataTable>
      <Modal open={helping !== null} onClose={() => setHelping(null)} title={`Help ${helping?.name ?? ''} sign in`}>
        {helping && <HelpSignIn workspaceId={w.id} person={helping} />}
      </Modal>
    </div>
  );
}

function HelpSignIn({ workspaceId, person }: { workspaceId: string; person: Person }) {
  const [link, setLink] = useState<string | null>(null);
  const send = useAct(
    () => call<{ emailed: boolean; link?: string }>(`/workspaces/${workspaceId}/sign-in-link`, 'POST', { userId: person.id }),
    (r) => (r.emailed ? `The link went to ${person.email}` : 'The link is ready'),
    (r) => setLink(r.link ?? null),
  );
  const codesOff = useAct(() => call(`/workspaces/${workspaceId}/codes-off`, 'POST', { userId: person.id }), 'Two-factor authentication is off');
  return (
    <div className="space-y-5 text-sm">
      <div>
        <p className="mb-2">
          {person.status === 'invited' ? 'Send the invitation again.' : 'They forgot their password: send a link to choose a new one.'} It goes to {person.email} and nowhere else.
        </p>
        <button type="button" className="btn btn-primary" disabled={send.isPending} onClick={() => send.mutate()}>
          Send the link
        </button>
        {link && (
          <div className="mt-3">
            <Field label="This server sends no email. Pass the link on yourself" hint="It works once and is not shown again.">
              <input readOnly value={link} onFocus={(e) => e.target.select()} className="field text-xs" />
            </Field>
          </div>
        )}
      </div>
      {person.status === 'active' && (
        <div className="border-t border-slate-200 pt-4">
          <p className="mb-2">They lost the phone they use for two-factor authentication. Make sure it is really them, for example by calling the company on a number you already have. They are told about it by email.</p>
          <button type="button" className="btn" disabled={codesOff.isPending} onClick={() => codesOff.mutate()}>
            Reset two-factor authentication
          </button>
        </div>
      )}
    </div>
  );
}

function WorkCard({ w }: { w: WorkspaceDetail }) {
  const retry = useAct(
    () => call<{ started: number }>(`/workspaces/${w.id}/retry-failed`, 'POST'),
    (r) => (r.started === 1 ? 'One request is read again' : `${r.started} requests are read again`),
  );
  return (
    <SectionCard title="Mail, ERP and failures">
      <dl className="space-y-3">
        {w.mailboxes.map((m) => (
          <div key={m.intake}>
            <dt className="font-medium">{m.address}</dt>
            <dd className="break-all text-slate-600">
              Redirect to {m.intake}. {m.lastMessageAt ? `Last mail ${formatDateTime(m.lastMessageAt)}.` : 'No mail yet.'}
            </dd>
          </div>
        ))}
        <div>
          <dt className="font-medium">ERP</dt>
          <dd className="text-slate-600">
            {w.erp.length === 0
              ? 'None connected. They work with files.'
              : w.erp.map((e) => `${e.provider} ${e.status.toLowerCase()}${e.checkedAt ? `, checked ${formatDateTime(e.checkedAt)}` : ''}`).join('. ')}
          </dd>
        </div>
      </dl>
      {w.kept > 0 && (
        <p className="mt-4">
          {w.kept.toLocaleString()} {w.kept === 1 ? 'email is' : 'emails are'} kept unread because the plan ended or the daily AI limit was reached. They are read when that is over.
        </p>
      )}
      {w.strangers > 0 && (
        <p className="mt-4">
          {w.strangers.toLocaleString()} {w.strangers === 1 ? 'email' : 'emails'} from unknown senders in the last 30 days went over the hourly limit and {w.strangers === 1 ? 'was' : 'were'} not read. The customer
          finds them under Requests, Failed.
        </p>
      )}
      <div className="mt-4 border-t border-slate-200 pt-4">
        {w.failedWork.length === 0 ? (
          <>
            <p className="text-slate-600">No failed requests.</p>
            <button type="button" className="btn mt-3" disabled={retry.isPending} onClick={() => retry.mutate()}>
              Look for mail that got lost
            </button>
          </>
        ) : (
          <>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
              <p className="font-medium">
                {w.failedWork.length === 50 ? '50 or more' : w.failedWork.length} failed {w.failedWork.length === 1 ? 'request' : 'requests'}
              </p>
              <button type="button" className="btn" disabled={retry.isPending} onClick={() => retry.mutate()}>
                Read them again
              </button>
            </div>
            <ul className="max-h-48 overflow-y-auto text-slate-600" tabIndex={0} aria-label="Failed requests">
              {w.failedWork.map((f) => (
                <li key={f.id}>
                  {formatDateTime(f.at)}, stopped at {f.stage || 'an unknown step'}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </SectionCard>
  );
}

function PastQuotesCard({ w }: { w: WorkspaceDetail }) {
  const [text, setText] = useState(String(w.pastSetupAskedAt ? PAST_QUOTES.setup.lines : w.pastLines));
  const lines = Number(text);
  const isFine = Number.isInteger(lines) && lines >= PAST_QUOTES.included && lines <= PAST_QUOTES.setup.lines;
  const save = useAct(() => call(`/workspaces/${w.id}/past-quotes`, 'PATCH', { lines }), 'The limit is changed');
  return (
    <SectionCard title="Past quotes for learning">
      {w.pastSetupAskedAt && (
        <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
          They asked for the setup on {formatDate(w.pastSetupAskedAt)}. Agree it with them, send the invoice for {formatMoney(PAST_QUOTES.setup.once)}, then raise the limit.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label="Lines they may load" hint={`From ${PAST_QUOTES.included.toLocaleString()}, which every plan includes, to ${PAST_QUOTES.setup.lines.toLocaleString()}.`}>
          <input className="field" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value.trim())} />
        </Field>
        {(lines !== w.pastLines || w.pastSetupAskedAt) && (
          <button type="submit" className="btn btn-primary mt-3" disabled={save.isPending || !isFine}>
            Save limit
          </button>
        )}
      </form>
    </SectionCard>
  );
}

function NoteCard({ w }: { w: WorkspaceDetail }) {
  const [note, setNote] = useState(w.note);
  const save = useAct(() => call(`/workspaces/${w.id}/note`, 'PATCH', { note }), 'Note saved');
  return (
    <SectionCard title="Our note" subtitle="Customers do not see this">
      <textarea aria-label="Our note" className="field min-h-28" maxLength={5000} value={note} onChange={(e) => setNote(e.target.value)} />
      {note !== w.note && (
        <button type="button" className="btn btn-primary mt-2" disabled={save.isPending} onClick={() => save.mutate()}>
          Save note
        </button>
      )}
    </SectionCard>
  );
}

function NameForm({ w, path, method, text, button, said, onDone }: { w: WorkspaceDetail; path: string; method: string; text: string; button: string; said: string; onDone: () => void }) {
  const [name, setName] = useState('');
  const act = useAct(() => call(`/workspaces/${w.id}/${path}`, method, { name }), said, onDone);
  return (
    <form
      className="space-y-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        act.mutate();
      }}
    >
      <p>{text}</p>
      <Field label={`Type “${w.name}” to go on`}>
        <input className="field" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="btn border-red-700 bg-red-700 text-white hover:bg-red-800" disabled={act.isPending || name.trim() !== w.name.trim()}>
          {button}
        </button>
      </div>
    </form>
  );
}

const dayIn = (months: number, from = new Date()) => {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(from.getUTCDate(), last));
  return d.toISOString().slice(0, 10);
};

function PaidForm({ w, onDone }: { w: WorkspaceDetail; onDone: () => void }) {
  const from = w.endsAt && new Date(w.endsAt) > new Date() ? new Date(w.endsAt) : new Date();
  const [until, setUntil] = useState(dayIn(1, from));
  const save = useAct(() => call(`/workspaces/${w.id}/paid`, 'POST', { until }), `Runs until ${dayOf(until)}`, onDone);
  return (
    <form
      className="space-y-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <p>For a payment by check or transfer, or to give them more time. Card payments through Stripe do this by themselves.</p>
      <Field label="Last day">
        <input type="date" required className="field" value={until} onChange={(e) => setUntil(e.target.value)} />
      </Field>
      <div className="flex flex-wrap gap-2">
        {(w.plan === 'pilot' ? [1] : [1, 3, 12]).map((m) => (
          <button key={m} type="button" className="btn" onClick={() => setUntil(dayIn(m, from))}>
            {m === 1 ? 'One month' : m === 12 ? 'One year' : `${m} months`}
          </button>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={save.isPending}>
          Save
        </button>
      </div>
    </form>
  );
}

function PlanForm({ w, onDone }: { w: WorkspaceDetail; onDone: () => void }) {
  const [form, setForm] = useState({
    plan: w.plan,
    monthlyPrice: w.monthlyPrice === null ? '' : String(w.monthlyPrice),
    included: String(w.included),
    endsAt: w.endsAt?.slice(0, 10) ?? '',
    cancelled: w.status === 'cancelled',
    billingCustomer: w.billingCustomer ?? '',
    readingFactor: String(w.readingFactor),
  });
  const save = useAct(
    () =>
      call(`/workspaces/${w.id}/plan`, 'PATCH', {
        plan: form.plan,
        monthlyPrice: form.monthlyPrice === '' ? null : Number(form.monthlyPrice),
        included: Number(form.included),
        endsAt: form.endsAt || null,
        cancelled: form.cancelled,
        billingCustomer: form.billingCustomer.trim() || null,
        readingFactor: Number(form.readingFactor),
      }),
    'Plan changed',
    onDone,
  );
  /** Another plan brings its own price, size and length, which can then be changed for this customer. */
  const choose = (plan: PlanId) => {
    const p = PLANS[plan];
    setForm({
      ...form,
      plan,
      monthlyPrice: p.monthly === null ? '' : String(p.monthly),
      included: p.requests === null ? form.included : String(p.requests),
      endsAt: p.days ? new Date(Date.now() + p.days * 86_400_000).toISOString().slice(0, 10) : dayIn(1),
      cancelled: false,
    });
  };
  const set = (name: 'monthlyPrice' | 'included' | 'endsAt' | 'billingCustomer' | 'readingFactor') => ({
    value: form[name],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [name]: e.target.value }),
    className: 'field',
  });
  const monthly = PLANS[form.plan].monthly;
  return (
    <form
      className="space-y-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Plan">
          <select className="field" value={form.plan} onChange={(e) => choose(e.target.value as PlanId)}>
            {PLAN_IDS.map((p) => (
              <option key={p} value={p}>
                {planName(p)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Dollars a month" hint={monthly ? `Billed annually: ${Math.round((monthly * YEARLY_MONTHS_PAID) / 12).toLocaleString()} a month` : undefined}>
          <input {...set('monthlyPrice')} type="number" min={0} step="0.01" disabled={form.plan === 'pilot'} />
        </Field>
        <Field label={form.plan === 'pilot' ? 'Requests in all' : 'Requests per month'}>
          <input {...set('included')} type="number" min={1} required />
        </Field>
        <Field label="Last day" hint="Empty means no end.">
          <input {...set('endsAt')} type="date" required={form.cancelled} />
        </Field>
        <Field label="Stripe customer" hint="Starts with cus_. Card payments then keep the last day up to date.">
          <input {...set('billingCustomer')} placeholder="cus_" />
        </Field>
        <Field label="Limit on AI use" hint="Raise it when they were told the limit is reached.">
          <select {...set('readingFactor')}>
            {[...new Set([1, 2, 5, 10, w.readingFactor])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? 'Normal' : `${n} times the normal limit`}
                </option>
              ))}
          </select>
        </Field>
      </div>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={form.cancelled} onChange={(e) => setForm({ ...form, cancelled: e.target.checked })} />
        <span>Cancel at the end of the paid period, without a grace period</span>
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={save.isPending}>
          Save plan
        </button>
      </div>
    </form>
  );
}
