import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ROLE_WORDS, UPDATES_WORDING } from '@cd/contracts';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { goToProvider, ProviderMark, type ProviderName, useProviders } from '../components/ProviderButtons';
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
            Display name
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
    <SectionCard title="Email notifications">
      <label className="flex items-start gap-2.5">
        <input
          type="checkbox"
          checked={me.emailAlerts}
          disabled={busy}
          onChange={(e) => void save({ emailAlerts: e.target.checked }, e.target.checked ? 'Email notifications are on' : 'Email notifications are off')}
          className="mt-0.5 h-4 w-4"
        />
        <span>
          Email me when something needs my attention
          <span className="block text-slate-600">Sent only for items you have not opened after ten minutes, at most once an hour.</span>
        </span>
      </label>
    </SectionCard>
  );
}

type MyUpdates = { open: boolean; state: 'off' | 'waiting' | 'on' };

/** Product updates: only for whoever asks for them, and confirmed by email like on the website. */
export function ProductUpdates() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const me = useAuth().session!.user;
  const [busy, setBusy] = useState(false);
  const { data } = useQuery({ queryKey: ['updates', 'mine'], queryFn: () => apiFetch<MyUpdates>('/v1/updates/mine') });
  if (!data || (!data.open && data.state === 'off')) return null;
  const set = async (on: boolean) => {
    setBusy(true);
    try {
      const now = await apiFetch<MyUpdates>('/v1/updates/mine', { method: 'PUT', body: JSON.stringify({ on }) });
      qc.setQueryData(['updates', 'mine'], now);
      if (on && now.state === 'off') notify('error', `We cannot send updates to ${me.email}, because an email to it came back or was reported as spam`);
      else notify('success', now.state === 'waiting' ? `Click the link we sent to ${me.email} to confirm` : 'You get no more product updates');
    } catch (err) {
      notify('error', reason(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard title="Product updates">
      <label className="flex items-start gap-2.5">
        <input type="checkbox" checked={data.state !== 'off'} disabled={busy} onChange={(e) => void set(e.target.checked)} className="mt-0.5 h-4 w-4" />
        <span>
          {UPDATES_WORDING}
          {data.state === 'waiting' && <span className="block font-medium">Not confirmed yet. Click the link in the email we sent to {me.email}.</span>}
        </span>
      </label>
    </SectionCard>
  );
}

const PROVIDER_NAMES: Record<ProviderName, string> = { google: 'Google', microsoft: 'Microsoft' };

/** Accounts at Google or Microsoft this person signs in with. */
export function ConnectedAccounts() {
  const { signIn } = useAuth().session!.user;
  const { refetch } = useAuth();
  const { notify } = useToast();
  const providers = useProviders();
  const [asking, setAsking] = useState<ProviderName | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = (['google', 'microsoft'] as const)
    .map((id) => ({ id, account: signIn.accounts.find((a) => a.provider === id), isOffered: providers.some((p) => p.id === id) }))
    .filter((r) => r.account || r.isOffered);
  if (rows.length === 0) return null;

  const connect = async (id: ProviderName) => {
    setBusy(true);
    setError(null);
    try {
      await goToProvider(id, 'connect', { password });
    } catch (err) {
      setError(reason(err));
      setBusy(false);
    }
  };
  const disconnect = async (id: ProviderName) => {
    setBusy(true);
    try {
      await apiFetch(`/v1/auth/providers/${id}`, { method: 'DELETE' });
      notify('success', `You no longer sign in with ${PROVIDER_NAMES[id]}`);
      await refetch();
    } catch (err) {
      notify('error', reason(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard title={`Sign in with ${rows.map((r) => PROVIDER_NAMES[r.id]).join(' or ')}`}>
      <ul className="divide-y divide-slate-200">
        {rows.map(({ id, account }) => (
          <li key={id} className="py-3 first:pt-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <ProviderMark id={id} />
              <span className="min-w-0 flex-1 break-words">
                {PROVIDER_NAMES[id]}
                <span className="block text-slate-600">{account ? account.email : 'Not connected'}</span>
              </span>
              {account ? (
                <button type="button" className="btn" disabled={busy} aria-label={`Disconnect ${PROVIDER_NAMES[id]}`} onClick={() => void disconnect(id)}>
                  Disconnect
                </button>
              ) : (
                asking !== id && (
                  <button type="button" className="btn" disabled={busy} aria-label={`Connect ${PROVIDER_NAMES[id]}`} onClick={() => (signIn.password ? setAsking(id) : void connect(id))}>
                    Connect
                  </button>
                )
              )}
            </div>
            {asking === id && (
              <form
                className="mt-3 max-w-sm space-y-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void connect(id);
                }}
              >
                <div>
                  <label className="label" htmlFor="connect-password">
                    Your password
                  </label>
                  <input id="connect-password" type="password" required autoFocus autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="field" />
                </div>
                <div className="flex gap-2">
                  <button type="submit" className="btn btn-primary" disabled={busy}>
                    Continue to {PROVIDER_NAMES[id]}
                  </button>
                  <button type="button" className="btn" onClick={() => setAsking(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="mt-3 text-red-700">
          {error}
        </p>
      )}
    </SectionCard>
  );
}

/** For whoever joined with an account and has no password: the way to get one is the link for a forgotten one. */
function ChoosePassword({ email }: { email: string }) {
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    try {
      const { emailed } = await apiFetch<{ emailed: boolean }>('/v1/auth/password-link/request', { method: 'POST', body: JSON.stringify({ email }) });
      notify(emailed ? 'success' : 'info', emailed ? `A link to choose a password is on its way to ${email}` : 'Ask an admin at your company for a password link');
    } catch (err) {
      notify('error', reason(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SectionCard title="Password" subtitle="You have none here. You need one only if you want to sign in without Google or Microsoft.">
      <button type="button" className="btn" disabled={busy} onClick={() => void ask()}>
        Email me a link to choose one
      </button>
    </SectionCard>
  );
}

export function PasswordCard() {
  const { user } = useAuth().session!;
  return user.signIn.password ? <ChangePassword /> : <ChoosePassword email={user.email} />;
}

function ChangePassword() {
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
              Current password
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
