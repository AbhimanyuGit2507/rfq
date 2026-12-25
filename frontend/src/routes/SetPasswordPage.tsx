import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { Brand } from '../components/PublicPage';

const MIN_LENGTH = 10;

/** Opened from the link an admin passes on. The token is after the #, so no server log ever holds it. */
export function SetPasswordPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [token] = useState(() => window.location.hash.slice(1));
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const { data: link, error: linkError, refetch, isFetching } = useQuery({
    queryKey: ['password-link', token],
    queryFn: () =>
      apiFetch<{ email: string; workspace: string }>('/v1/auth/password-link/check', {
        method: 'POST',
        body: JSON.stringify({ token }),
      }),
    retry: (count, e) => !(e instanceof ApiError) && count < 2,
    staleTime: Infinity,
  });
  const dead = linkError instanceof ApiError && (linkError.status === 410 || linkError.status === 400);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== again) {
      setError('The two passwords are not the same.');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const { email } = await apiFetch<{ email: string }>('/v1/auth/password-link/use', {
        method: 'POST',
        body: JSON.stringify({ token, password }),
      });
      // Someone else can be signed in on this computer; the sign-in page has to find out.
      await qc.invalidateQueries({ queryKey: ['auth', 'me'] });
      navigate('/login', { replace: true, state: { email, passwordSet: true } });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Check your connection and try again.');
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-white px-6 py-12">
      <main className="w-full max-w-sm">
        <Brand />

        {linkError ? (
          <>
            <h1 className="text-xl font-semibold">{dead ? 'This link no longer works' : 'Could not check your link'}</h1>
            <p className="mt-2 text-sm text-slate-600">
              {dead
                ? 'It has expired, was already used, or was replaced by a newer one. Ask your administrator for a new link.'
                : 'Check your connection, then try again.'}
            </p>
            {dead ? (
              <Link to="/login" className="btn mt-6">
                Go to sign in
              </Link>
            ) : (
              <button type="button" className="btn btn-primary mt-6" disabled={isFetching} onClick={() => void refetch()}>
                Try again
              </button>
            )}
          </>
        ) : link ? (
          <>
            <h1 className="text-2xl font-semibold">Choose your password</h1>
            <p className="mt-1 text-sm text-slate-600">
              For {link.email} at {link.workspace}.
            </p>
            {error && (
              <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                {error}
              </div>
            )}
            <form onSubmit={save} className="mt-5 space-y-4">
              <input type="hidden" name="username" autoComplete="username" value={link.email} readOnly />
              <div>
                <label className="label" htmlFor="new-password">
                  New password, at least {MIN_LENGTH} characters
                </label>
                <input
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  required
                  autoFocus
                  minLength={MIN_LENGTH}
                  maxLength={128}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="field"
                />
              </div>
              <div>
                <label className="label" htmlFor="new-password-again">
                  The same password again
                </label>
                <input
                  id="new-password-again"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={again}
                  onChange={(e) => setAgain(e.target.value)}
                  className="field"
                />
              </div>
              <button type="submit" disabled={saving} className="btn btn-primary w-full py-2.5 text-sm">
                {saving ? 'Saving…' : 'Save password'}
              </button>
            </form>
          </>
        ) : (
          <p className="text-sm text-slate-600">Checking your link…</p>
        )}
      </main>
    </div>
  );
}
