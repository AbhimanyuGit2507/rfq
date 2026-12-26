import React, { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { Brand } from '../components/PublicPage';
import { usePageTitle, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { placeToReturn } from '../lib/return-to';

type Finished = { done: 'signed_in'; csrfToken: string; to: string } | { done: 'code_needed'; pendingToken: string } | { done: 'connected'; name: string };

/** Where Google and Microsoft send people back to, whether they signed in, joined or connected an account. */
export function SignInCallbackPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { notify } = useToast();
  const { session } = useAuth();
  const [params] = useSearchParams();
  const [problem, setProblem] = useState<string | null>(null);
  usePageTitle('Sign in');
  const used = useRef(false);

  useEffect(() => {
    // The code works once, so it is spent once.
    if (used.current) return;
    used.current = true;
    const [code, state] = [params.get('code'), params.get('state')];
    if (!code || !state) {
      setProblem('The sign-in was canceled. Nothing has changed.');
      return;
    }
    void (async () => {
      try {
        const res = await apiFetch<Finished>('/v1/auth/providers/callback', { method: 'POST', body: JSON.stringify({ code, state }) });
        if (res.done === 'code_needed') return navigate('/login', { replace: true, state: { pendingToken: res.pendingToken } });
        if (res.done === 'signed_in') {
          setCsrfToken(res.csrfToken);
          // Nothing of whoever was signed in here before may be shown.
          qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
        }
        await qc.refetchQueries({ queryKey: ['auth', 'me'] });
        if (res.done === 'connected') notify('success', `You can now sign in with ${res.name}`);
        navigate(res.done === 'connected' ? '/email' : res.to === '/today' ? placeToReturn() : res.to, { replace: true });
      } catch (err) {
        setProblem(err instanceof ApiError ? err.message : 'Could not reach the server. Check your connection and try again.');
      }
    })();
  }, [params, navigate, notify, qc]);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-white px-6 py-12">
      <main className="w-full max-w-sm">
        <Brand />
        {problem ? (
          <>
            <h1 className="text-2xl font-semibold">{session ? 'The account was not connected' : 'You are not signed in'}</h1>
            <p role="alert" className="mt-2 text-sm text-slate-600">
              {problem}
            </p>
            <Link to={session ? '/email' : '/login'} className="btn btn-primary mt-6">
              {session ? 'Back to your account' : 'Go to sign in'}
            </Link>
          </>
        ) : (
          <p role="status" className="text-sm text-slate-600">
            Signing you in…
          </p>
        )}
      </main>
    </div>
  );
}
