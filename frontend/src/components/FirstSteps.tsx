import React from 'react';
import { Link } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { useAuth } from '../lib/auth';
import { useMail } from '../lib/mail';
import { useSetup } from '../lib/setup';
import { HexMark } from './HexMark';

/** What someone new does once, on Today until it is done or put away. An admin sees above it what is left of the setup. */
export function FirstSteps() {
  const { session, can, refetch } = useAuth();
  const { data: mail } = useMail();
  const { steps: setup, next, settled } = useSetup();
  const me = session!.user;

  const hide = async () => {
    await apiFetch('/v1/auth/me', { method: 'PATCH', body: JSON.stringify({ firstStepsHidden: true }) });
    await refetch();
  };

  const canConnect = can('quote:send') && mail?.providers.some((p) => p.configured);
  const steps = [
    ...(canConnect ? [{ done: mail!.account?.status === 'connected', title: 'Connect your mailbox', text: 'Send quotes from your own address.' }] : []),
    { done: me.twoStep, title: 'Turn on two-factor authentication', text: 'Protects your account if your password is stolen.' },
  ];
  const how =
    me.role === 'readonly'
      ? 'You can open every request, quote and order. Nothing you do here changes them.'
      : 'A buyer’s email arrives under Requests with its quote already drafted. Lines marked in yellow need review. Resolve those, then send.';

  const own = Boolean(mail) && !me.firstStepsHidden && steps.some((s) => !s.done);
  if (!next && !own) return null;

  return (
    <section className="sheet divide-y divide-slate-200">
      {next && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div>
            <h2 className="font-semibold">
              Setup: {settled} of {setup.length} done
            </h2>
            <p className="text-slate-700">
              Next: {next.title.charAt(0).toLowerCase() + next.title.slice(1)}, about {next.takes}.
            </p>
          </div>
          <Link to="/onboarding" className="btn btn-primary">
            Continue setup
          </Link>
        </div>
      )}
      {own && (
        <div className="px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-semibold">Your account</h2>
            <button type="button" className="btn" onClick={() => void hide()}>
              Dismiss
            </button>
          </div>
          <p className="mt-1 max-w-prose text-slate-700">{how}</p>
          <ul className="mt-3 space-y-2">
            {steps.map((s) => (
              <li key={s.title} className="flex items-start gap-3">
                <HexMark state={s.done ? 'settled' : 'open'} className="mt-0.5 h-5 w-5 shrink-0" label={s.done ? 'Done' : 'Not done'} />
                <span>
                  {s.done ? (
                    <span className="text-slate-600">{s.title}</span>
                  ) : (
                    <>
                      <Link to="/email" className="link font-semibold">
                        {s.title}
                      </Link>
                      <span className="block text-slate-600">{s.text}</span>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
