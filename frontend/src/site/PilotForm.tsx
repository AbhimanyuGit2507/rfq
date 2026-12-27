import React, { useEffect, useState } from 'react';
import { UPDATES_WORDING } from '@cd/contracts';
import { apiFetch, ApiError } from '../api/client';
import { useUpdatesOpen } from './UpdatesForm';

const ERPS = ['QuickBooks Desktop', 'QuickBooks Online', 'Odoo', 'Another ERP', 'None'];

export function PilotForm() {
  const [state, setState] = useState<'open' | 'closed' | 'sending' | 'sent'>('open');
  const [problem, setProblem] = useState<string | null>(null);
  const updatesOpen = useUpdatesOpen();

  useEffect(() => {
    apiFetch<{ open: boolean }>('/v1/pilot-requests')
      .then((r) => !r.open && setState('closed'))
      // Cannot be asked: sending will say what is wrong.
      .catch(() => undefined);
  }, []);

  const send = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget));
    setProblem(null);
    setState('sending');
    try {
      await apiFetch('/v1/pilot-requests', { method: 'POST', body: JSON.stringify(form) });
      setState('sent');
    } catch (err) {
      setState('open');
      setProblem(err instanceof ApiError && err.status < 500 ? err.message : 'Your request was not sent. What you typed is still here, so please try again in a minute.');
    }
  };

  if (state === 'sent' || state === 'closed') {
    return (
      <div role="status" className="self-start rounded-xl bg-white p-6 text-slate-900 sm:p-8">
        <h3 className="text-xl font-semibold">{state === 'sent' ? 'Your request is on its way' : 'Pilots are not open yet'}</h3>
        <p className="mt-2 text-slate-700">
          {state === 'sent' ? 'We will answer by email. Until then there is nothing you need to prepare.' : 'We are not taking requests on this page at the moment. Please look in again later.'}
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void send(e)} className="self-start rounded-xl bg-white p-6 text-slate-900 sm:p-8">
      <h3 className="text-xl font-semibold">Request a pilot</h3>
      <div className="mt-5 grid gap-5 sm:grid-cols-2">
        <Field label="Your name" name="name" autoComplete="name" maxLength={100} />
        <Field label="Company" name="company" autoComplete="organization" maxLength={150} />
        <Field label="Work email" name="email" type="email" autoComplete="email" maxLength={200} />
        <div>
          <label htmlFor="pilot-erp" className="label text-sm!">
            Your ERP
          </label>
          <select id="pilot-erp" name="erp" required defaultValue="" className="field min-h-11 text-base!">
            <option value="" disabled>
              Choose one
            </option>
            {ERPS.map((erp) => (
              <option key={erp}>{erp}</option>
            ))}
          </select>
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="pilot-note" className="label text-sm!">
            What do you sell, and how do requests reach you? (optional)
          </label>
          <textarea id="pilot-note" name="note" rows={4} maxLength={2000} className="field text-base!" />
        </div>
        {updatesOpen && (
          <label className="flex items-start gap-2.5 sm:col-span-2">
            <input type="checkbox" name="updates" value="yes" className="mt-1 h-4 w-4 shrink-0" />
            <span className="text-sm">{UPDATES_WORDING}</span>
          </label>
        )}
        {/* People do not see this one. Programs that fill in every box do. */}
        <div className="hidden" aria-hidden="true">
          <label>
            Website <input name="website" tabIndex={-1} autoComplete="off" />
          </label>
        </div>
      </div>
      {problem && (
        <p role="alert" className="mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-red-800">
          {problem}
        </p>
      )}
      <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
        <button type="submit" disabled={state === 'sending'} className="site-btn site-btn-blue">
          {state === 'sending' ? 'Sending…' : 'Send request'}
        </button>
        <p className="text-sm text-slate-600">
          We use your details to answer you{updatesOpen && ', and for updates only if you tick the box'}.{' '}
          <a href="/privacy" className="link underline">
            Privacy
          </a>
        </p>
      </div>
    </form>
  );
}

function Field({ label, name, ...input }: { label: string; name: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div>
      <label htmlFor={`pilot-${name}`} className="label text-sm!">
        {label}
      </label>
      <input id={`pilot-${name}`} name={name} required className="field min-h-11 text-base!" {...input} />
    </div>
  );
}
