import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ROLE_WORDS, type UserRole } from '@cd/contracts';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { goToProvider, ProviderButtons, type ProviderName } from '../components/ProviderButtons';
import { Brand } from '../components/PublicPage';
import { usePageTitle } from '../components/ui';

const MIN_LENGTH = 10;

interface LinkInfo {
  email: string;
  workspace: string;
  name: string;
  role: UserRole | null;
  /** They are new here. Otherwise they have forgotten their password. */
  invited: boolean;
  invitedBy: string | null;
}

/** Where someone new joins, and where someone who forgot their password chooses another. The token is after the #, so no server log ever holds it. */
export function SetPasswordPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [token] = useState(() => window.location.hash.slice(1));
  const [password, setPassword] = useState('');
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [saving, setSaving] = useState(false);

  usePageTitle('Set your password');
  const { data: link, error: linkError, refetch, isFetching } = useQuery({
    queryKey: ['password-link', token],
    queryFn: () =>
      apiFetch<LinkInfo>('/v1/auth/password-link/check', {
        method: 'POST',
        body: JSON.stringify({ token }),
      }),
    retry: (count, e) => !(e instanceof ApiError) && count < 2,
    staleTime: Infinity,
  });
  const dead = linkError instanceof ApiError && (linkError.status === 410 || linkError.status === 400);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const { email, signedIn, csrfToken } = await apiFetch<{ email: string; signedIn: boolean; csrfToken?: string }>('/v1/auth/password-link/use', {
        method: 'POST',
        body: JSON.stringify({ token, password, ...(link!.invited ? { name: name ?? link!.name } : {}) }),
      });
      if (signedIn) {
        setCsrfToken(csrfToken!);
        // Nothing of whoever was signed in here before may be shown.
        qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
        await qc.refetchQueries({ queryKey: ['auth', 'me'] });
        // Whoever opens a new workspace starts by setting it up. Everybody else starts with the day's work.
        navigate(link!.role === 'admin' && !link!.invitedBy ? '/onboarding' : '/today', { replace: true });
        return;
      }
      // Someone else can be signed in on this computer; the sign-in page has to find out.
      await qc.invalidateQueries({ queryKey: ['auth', 'me'] });
      navigate('/login', { replace: true, state: { email, passwordSet: true } });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Check your connection and try again.');
      setSaving(false);
    }
  };

  /** Joins without a password. The invitation goes along, and is used up only when the account fits it. */
  const joinWith = async (id: ProviderName) => {
    setError(null);
    setSaving(true);
    try {
      await goToProvider(id, 'start', { invitation: token, name: (name ?? link!.name).trim() || undefined });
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
                ? 'It has expired, was already used, or was replaced by a newer one. Ask the admin of your workspace for a new one.'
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
            <h1 className="text-2xl font-semibold">{link.invited ? `Join ${link.workspace}` : 'Choose a new password'}</h1>
            <p className="mt-1 text-sm text-slate-600">
              {link.invited
                ? `${link.invitedBy ? `${link.invitedBy} invited you. ` : ''}You sign in as ${link.email}.`
                : `For ${link.email} at ${link.workspace}.`}
            </p>
            {link.invited && link.role && (
              <p className="mt-4 rounded-lg bg-blue-50 px-3 py-2.5 text-sm">
                <span className="font-semibold">{ROLE_WORDS[link.role].name}.</span> {ROLE_WORDS[link.role].can}
              </p>
            )}
            {error && (
              <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                {error}
              </div>
            )}
            <form onSubmit={save} className="mt-5 space-y-4">
              <input type="hidden" name="username" autoComplete="username" value={link.email} readOnly />
              {link.invited && (
                <div>
                  <label className="label" htmlFor="join-name">
                    Display name
                  </label>
                  <input
                    id="join-name"
                    required
                    maxLength={200}
                    autoComplete="name"
                    value={name ?? link.name}
                    onChange={(e) => setName(e.target.value)}
                    className="field"
                  />
                </div>
              )}
              <div>
                <label className="label" htmlFor="new-password">
                  New password, at least {MIN_LENGTH} characters
                </label>
                <input
                  id="new-password"
                  type={shown ? 'text' : 'password'}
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
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={shown} onChange={(e) => setShown(e.target.checked)} className="h-4 w-4" />
                Show the password
              </label>
              <button type="submit" disabled={saving} className="btn btn-primary w-full py-2.5 text-sm">
                {saving ? 'Saving…' : link.invited ? 'Join' : 'Save password'}
              </button>
            </form>
            {link.invited && <ProviderButtons verb="Join" disabled={saving} choose={(_, id) => void joinWith(id)} />}
          </>
        ) : (
          <p className="text-sm text-slate-600">Checking your link…</p>
        )}
      </main>
    </div>
  );
}
