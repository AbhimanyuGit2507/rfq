import React, { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { HexMark, Logo } from '../components/HexMark';
import { useAuth } from '../lib/auth';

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
  const { session, refetch } = useAuth();
  const from = useLocation().state as { email?: string; passwordSet?: boolean } | null;
  const [email, setEmail] = useState(from?.email ?? '');
  const [password, setPassword] = useState('');
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Leaving only once the session has loaded: going earlier bounced people straight back here.
  if (session) return <Navigate to="/today" replace />;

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
        setError('Type your work email first, then press “I forgot my password”.');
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
      await refetch();
    });

  return (
    <div className="grid min-h-dvh bg-slate-100 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="flex flex-col justify-center px-6 py-12 sm:px-16">
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-10 flex items-center gap-2.5">
            <Logo className="h-9 w-9" />
            <span className="text-lg font-semibold">Counterdesk</span>
          </div>

          <h1 className="text-xl font-semibold">{pendingToken ? 'Enter your code' : 'Sign in'}</h1>
          {pendingToken && <p className="mt-1 text-sm text-slate-600">Six digits from your authenticator app.</p>}

          {from?.passwordSet && !pendingToken && !error && (
            <p role="status" className="mt-1 text-sm text-slate-600">
              Your password is saved. Sign in with it now.
            </p>
          )}

          {notice && (
            <p role="status" className="mt-4 rounded-lg bg-white px-3 py-2 text-sm">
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
              <p className="text-sm text-slate-600">Lost your phone? An admin at your company can turn the codes off for you.</p>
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
              <button type="button" className="text-sm text-blue-700 underline" disabled={submitting} onClick={(e) => void forgot(e)}>
                I forgot my password
              </button>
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
      </div>

      <div className="hidden items-center justify-center bg-slate-200 p-12 lg:flex">
        <SampleTicket />
      </div>
    </div>
  );
}

/** What the product does, shown on one buyer's email instead of described. */
function SampleTicket() {
  return (
    <figure className="w-full max-w-lg">
      <div className="rounded-xl bg-white p-6">
        <p className="text-sm leading-7 text-slate-700">
          Can you quote these for Friday?
          <br />
          100 ea 3/8-16 x 1-1/2 hex cap screw grade 8
          <br />
          <span className="bg-amber-200 px-0.5">20 ea 1/4-20 x 1 ss hex bolt</span>
        </p>
      </div>
      <div className="mt-3 flex items-start gap-3 rounded-xl bg-white p-4 text-sm">
        <HexMark state="settled" className="mt-0.5 h-5 w-5" />
        <div>
          <div className="font-semibold">Hex cap screw 3/8-16 x 1-1/2, grade 8</div>
          <div className="text-slate-600">Size, length and grade all agree. Priced.</div>
        </div>
      </div>
      <div className="mt-px flex items-start gap-3 rounded-xl bg-amber-50 p-4 text-sm">
        <HexMark state="open" className="mt-0.5 h-5 w-5" />
        <div>
          <div className="font-semibold">304 or 316?</div>
          <div className="text-slate-700">The buyer only wrote “ss”. Left blank until you choose.</div>
        </div>
      </div>
      <figcaption className="mt-5 max-w-md text-lg font-semibold leading-snug">
        Counterdesk fills in what the email makes certain and asks you about the rest.
      </figcaption>
    </figure>
  );
}
