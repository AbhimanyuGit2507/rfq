import React, { useEffect, useId, useState } from 'react';
import { UPDATES_WORDING } from '@cd/contracts';
import { apiFetch, ApiError } from '../api/client';

/** Whether anybody can ask for product updates yet. Until the server says so, nothing about them is shown. */
export function useUpdatesOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    apiFetch<{ open: boolean }>('/v1/updates')
      .then((r) => setOpen(r.open))
      .catch(() => undefined);
  }, []);
  return open;
}

/** In the footer. The address counts only after its owner has clicked the link we send. */
export function UpdatesForm() {
  const open = useUpdatesOpen();
  const id = useId();
  const [state, setState] = useState<'typing' | 'sending' | 'sent'>('typing');
  const [problem, setProblem] = useState<string | null>(null);
  if (!open) return null;

  const send = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget));
    setProblem(null);
    setState('sending');
    try {
      await apiFetch('/v1/updates', { method: 'POST', body: JSON.stringify(form) });
      setState('sent');
    } catch (err) {
      setState('typing');
      setProblem(err instanceof ApiError && err.status < 500 ? err.message : 'That did not go through. Please try again in a minute.');
    }
  };

  if (state === 'sent') {
    return (
      <p role="status" className="max-w-sm text-sm">
        <span className="block font-semibold text-white">Look in your inbox</span>
        We sent you a link to confirm. Updates start only after you click it.
      </p>
    );
  }
  return (
    <form onSubmit={(e) => void send(e)} className="max-w-sm text-sm">
      <label htmlFor={id} className="font-semibold text-white">
        Product updates
      </label>
      <p className="mt-1">{UPDATES_WORDING}</p>
      <div className="mt-3 flex gap-2">
        <input id={id} name="email" type="email" required maxLength={200} autoComplete="email" placeholder="Work email" className="field min-h-11 flex-1 text-base! text-slate-900" />
        <button type="submit" disabled={state === 'sending'} className="site-btn site-btn-white">
          {state === 'sending' ? 'Sending…' : 'Sign up'}
        </button>
      </div>
      <div className="hidden" aria-hidden="true">
        <label>
          Website <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      {problem && (
        <p role="alert" className="mt-2 font-medium text-amber-200">
          {problem}
        </p>
      )}
    </form>
  );
}
