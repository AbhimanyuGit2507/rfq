import React, { useState } from 'react';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';

/** A code from the phone on top of the password. Each person turns it on for themselves. */
export function TwoStepCard() {
  const { session, refetch } = useAuth();
  const { notify } = useToast();
  const [setup, setSetup] = useState<{ secretBase32: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [currentCode, setCurrentCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const on = session?.user.twoStep ?? false;
  const askPassword = !on && (session?.user.signIn.password ?? false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const start = () => run(async () => setSetup(await apiFetch('/v1/auth/mfa/setup', { method: 'POST' })));
  const confirm = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await apiFetch('/v1/auth/mfa/confirm', {
        method: 'POST',
        body: JSON.stringify({ secretBase32: setup!.secretBase32, code, ...(on ? { currentCode } : {}), ...(askPassword ? { password } : {}) }),
      });
      setSetup(null);
      setCode('');
      setCurrentCode('');
      setPassword('');
      notify('success', 'Two-factor authentication is on');
      await refetch();
    });
  };
  const codeField = (id: string, label: string, value: string, set: (v: string) => void) => (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={value}
        onChange={(e) => set(e.target.value)}
        className="field max-w-40 tracking-[0.2em]"
      />
    </div>
  );

  return (
    <SectionCard title="Two-factor authentication" subtitle={on ? 'On. You sign in with your password and a code from your authenticator app.' : 'Off. Signing in does not ask for a code.'}>
      {!setup ? (
        <button type="button" className={`btn ${on ? '' : 'btn-primary'}`} disabled={busy} onClick={() => void start()}>
          {on ? 'Use another phone' : 'Turn on two-factor authentication'}
        </button>
      ) : (
        <form onSubmit={confirm} className="space-y-3 text-sm">
          <p>
            In your authenticator app, add an account and type this key. On your phone you can{' '}
            <a className="text-blue-700 underline" href={setup.otpauthUri}>
              open the app directly
            </a>
            .
          </p>
          <p className="break-all rounded-lg bg-slate-100 px-3 py-2 font-mono">{setup.secretBase32.match(/.{1,4}/g)!.join(' ')}</p>
          {on && codeField('current-code', 'Code from the phone you use now', currentCode, setCurrentCode)}
          {codeField('new-code', on ? 'Code from the new phone' : 'Code the app shows', code, setCode)}
          {askPassword && (
            <div>
              <label className="label" htmlFor="two-step-password">
                Your password
              </label>
              <input id="two-step-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className="field max-w-64" />
            </div>
          )}
          <div className="flex gap-2">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Turn on
            </button>
            <button type="button" className="btn" onClick={() => setSetup(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      )}
    </SectionCard>
  );
}
