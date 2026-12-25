import React, { useState } from 'react';
import { ROLE_WORDS } from '@cd/contracts';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';

const reason = (err: unknown) => (err instanceof ApiError ? err.message : 'Could not reach the server. Try again.');

function useSaveMe() {
  const { refetch } = useAuth();
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);
  const save = async (change: { name?: string; emailAlerts?: boolean }, said: string) => {
    setBusy(true);
    try {
      await apiFetch('/v1/auth/me', { method: 'PATCH', body: JSON.stringify(change) });
      notify('success', said);
      await refetch();
    } catch (err) {
      notify('error', reason(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, save };
}

export function NameCard() {
  const me = useAuth().session!.user;
  const { busy, save } = useSaveMe();
  const [name, setName] = useState(me.name);
  return (
    <SectionCard title="You" subtitle={`${me.email}. ${ROLE_WORDS[me.role].name}.`}>
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save({ name }, 'Your name is saved');
        }}
      >
        <div className="flex-1">
          <label className="label" htmlFor="my-name">
            Name, as buyers and colleagues see it
          </label>
          <input id="my-name" required maxLength={200} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className="field" />
        </div>
        <button type="submit" className="btn py-2.5" disabled={busy || !name.trim() || name.trim() === me.name}>
          Save name
        </button>
      </form>
    </SectionCard>
  );
}

export function AlertEmails() {
  const me = useAuth().session!.user;
  const { busy, save } = useSaveMe();
  return (
    <SectionCard title="Alerts by email">
      <label className="flex items-start gap-2.5">
        <input
          type="checkbox"
          checked={me.emailAlerts}
          disabled={busy}
          onChange={(e) => void save({ emailAlerts: e.target.checked }, e.target.checked ? 'Alerts also come by email' : 'Alerts stay in the app')}
          className="mt-0.5 h-4 w-4"
        />
        <span>
          Email me when something waits for me
          <span className="block text-slate-600">Only what you have not seen here after ten minutes, and at most once an hour.</span>
        </span>
      </label>
    </SectionCard>
  );
}

export function PasswordCard() {
  const { notify } = useToast();
  const { session, refetch } = useAuth();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { csrfToken } = await apiFetch<{ csrfToken: string }>('/v1/auth/password', { method: 'POST', body: JSON.stringify({ current, next }) });
      setCsrfToken(csrfToken);
      await refetch();
      notify('success', 'Your password is changed. Other devices are signed out.');
      setOpen(false);
      setCurrent('');
      setNext('');
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard title="Password">
      {!open ? (
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Change password
        </button>
      ) : (
        <form onSubmit={(e) => void change(e)} className="max-w-sm space-y-3">
          <input type="hidden" name="username" autoComplete="username" value={session!.user.email} readOnly />
          <div>
            <label className="label" htmlFor="current-password">
              The password you use now
            </label>
            <input id="current-password" type="password" required autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className="field" />
          </div>
          <div>
            <label className="label" htmlFor="next-password">
              New password, at least 10 characters
            </label>
            <input id="next-password" type="password" required minLength={10} maxLength={128} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className="field" />
          </div>
          {error && (
            <p role="alert" className="text-red-700">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Change password
            </button>
            <button type="button" className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </SectionCard>
  );
}
