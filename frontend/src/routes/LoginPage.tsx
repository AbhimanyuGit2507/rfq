import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { HexMark } from '../components/HexMark';
import { goToProvider, ProviderButtons } from '../components/ProviderButtons';
import { Brand } from '../components/PublicPage';
import { usePageTitle } from '../components/ui';
import { useAuth } from '../lib/auth';
import { placeToReturn } from '../lib/return-to';

/** Accounts created by the local seed script. Never offered in a production build. */
const DEMO_USERS = import.meta.env.DEV
  ? [
      { label: 'Admin', email: 'admin@acme.test' },
      { label: 'Rep', email: 'rep@acme.test' },
      { label: 'Manager', email: 'manager@acme.test' },
    ]
  : [];
const DEMO_PASSWORD = 'Counterdesk123!';

export function LoginPage() {
  const qc = useQueryClient();
  const { session, refetch } = useAuth();
  usePageTitle('Sign in');
  const from = useLocation().state as { email?: string; passwordSet?: boolean; pendingToken?: string } | null;
  const [email, setEmail] = useState(from?.email ?? '');
  const [password, setPassword] = useState('');
  const [pendingToken, setPendingToken] = useState<string | null>(from?.pendingToken ?? null);
  const [mfaCode, setMfaCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Leaving only once the session has loaded: going earlier bounced people straight back here.
  // Whoever still owes a code came back from Google or Microsoft, and is not the one signed in here.
  if (session && !pendingToken) return <Navigate to={placeToReturn()} replace />;

  const run = async (e: React.FormEvent, fn: () => Promise<void>) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const signIn = (e: React.FormEvent) =>
    run(e, async () => {
      const res = await apiFetch<{ mfaRequired: boolean; pendingToken?: string; csrfToken?: string }>('/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (res.mfaRequired && res.pendingToken) {
        setPendingToken(res.pendingToken);
        return;
      }
      if (res.csrfToken) setCsrfToken(res.csrfToken);
      await refetch();
    });

  const forgot = (e: React.FormEvent) =>
    run(e, async () => {
      if (!email.includes('@')) {
        setError('Type your work email first, then press “Forgot password?”.');
        return;
      }
      const { emailed } = await apiFetch<{ emailed: boolean }>('/v1/auth/password-link/request', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() }),
      });
      setNotice(
        emailed
          ? `If ${email.trim()} can sign in here, a link to choose a new password is on its way.`
          : 'Ask your administrator for a new password link.',
      );
    });

  const verify = (e: React.FormEvent) =>
    run(e, async () => {
      const res = await apiFetch<{ csrfToken: string }>('/v1/auth/mfa', {
        method: 'POST',
        body: JSON.stringify({ pendingToken, code: mfaCode }),
      });
      setCsrfToken(res.csrfToken);
      // Nothing of whoever was signed in here before may be shown.
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      await refetch();
      setPendingToken(null);
    });

  return (
    <div className="grid min-h-dvh bg-white lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <main className="flex flex-col justify-center px-6 py-12 sm:px-16">
        <div className="mx-auto w-full max-w-sm">
          <Brand />

          <h1 className="text-2xl font-semibold">{pendingToken ? 'Enter your code' : 'Sign in'}</h1>
          {pendingToken && <p className="mt-1 text-sm text-slate-600">Six digits from your authenticator app.</p>}

          {from?.passwordSet && !pendingToken && !error && (
            <p role="status" className="mt-1 text-sm text-slate-600">
              Your password is saved. Sign in with it now.
            </p>
          )}

          {notice && (
            <p role="status" className="mt-4 rounded-lg bg-blue-50 px-3 py-2 text-sm">
              {notice}
            </p>
          )}

          {error && (
            <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              {error}
            </div>
          )}

          {pendingToken ? (
            <form onSubmit={verify} className="mt-5 space-y-4">
              <input
                aria-label="Six-digit code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                autoFocus
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
                className="field text-center text-lg tracking-[0.3em]"
              />
              <button type="submit" disabled={submitting} className="btn btn-primary w-full py-2.5 text-sm">
                {submitting ? 'Checking…' : 'Continue'}
              </button>
              <p className="text-sm text-slate-600">Lost your phone? An admin at your company can reset two-factor authentication for you.</p>
            </form>
          ) : (
            <form onSubmit={signIn} className="mt-5 space-y-4">
              <div>
                <label className="label" htmlFor="email">
                  Work email
                </label>
                <input
                  id="email"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="field"
                />
              </div>
              <div>
                <label className="label" htmlFor="password">
                  Password
                </label>
                <input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="field"
                />
              </div>
              <button type="submit" disabled={submitting} className="btn btn-primary w-full py-2.5 text-sm">
                {submitting ? 'Signing in…' : 'Sign in'}
              </button>
              <button type="button" className="link" disabled={submitting} onClick={(e) => void forgot(e)}>
                Forgot password?
              </button>
              <ProviderButtons verb="Sign in" disabled={submitting} choose={(e, id) => void run(e, () => goToProvider(id, 'start'))} />
            </form>
          )}

          {DEMO_USERS.length > 0 && !pendingToken && (
            <div className="mt-8 flex items-center gap-2 text-xs text-slate-500">
              Demo data:
              {DEMO_USERS.map((u) => (
                <button
                  key={u.email}
                  type="button"
                  onClick={() => {
                    setEmail(u.email);
                    setPassword(DEMO_PASSWORD);
                  }}
                  className="font-medium text-blue-700 underline-offset-2 hover:underline"
                >
                  {u.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </main>

      <aside aria-label="What Counterdesk does" className="hidden items-center justify-center bg-blue-900 p-12 lg:flex">
        <SampleTicket />
      </aside>
    </div>
  );
}

/** What the product does, shown on one buyer's email instead of described. */
function SampleTicket() {
  return (
    <figure className="w-full max-w-xl text-white">
      <figcaption className="wide mb-8 text-2xl font-semibold leading-tight text-balance">
        Counterdesk fills in what the email makes certain and asks you about the rest.
      </figcaption>
      <div className="relative">
        <Scribed />
        <div className="relative rounded-xl bg-white px-6 py-5 text-base leading-8 text-slate-800">
          Can you quote these for Friday?
          <br />
          100 ea 3/8-16 x 1-1/2 hex cap screw grade 8
          <br />
          <span className="rounded-sm bg-amber-200 px-1 -mx-1">20 ea 1/4-20 x 1 ss hex bolt</span>
        </div>
        <div className="relative ml-14 mt-6 overflow-hidden rounded-xl text-slate-900">
          <div className="flex items-center gap-3 bg-white px-5 py-4">
            <HexMark state="settled" className="h-6 w-6" />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">Hex cap screw 3/8-16 x 1-1/2, grade 8</div>
              <div className="text-slate-600">Size, length and grade all agree</div>
            </div>
            <div className="font-semibold tabular-nums">$41.00</div>
          </div>
          <div className="flex items-center gap-3 bg-amber-200 px-5 py-4">
            <HexMark state="open" className="h-6 w-6" />
            <div>
              <div className="font-semibold">304 or 316?</div>
              <div>The buyer only wrote “ss”, so this stays blank until you choose</div>
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}

/** Layout lines from each line of the email to its answer, as scribed on blued steel. */
function Scribed() {
  return (
    <svg aria-hidden="true" className="absolute -left-4 top-0 h-full w-20" fill="none" stroke="var(--color-blue-300)" strokeWidth="1.5">
      <path d="M20 69H6v148h62" />
      <path d="M20 101H13v190h55" />
    </svg>
  );
}
