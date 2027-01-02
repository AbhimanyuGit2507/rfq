import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { HexMark } from '../components/HexMark';
import { MailInstructions } from '../components/MailInstructions';
import { TradeChoice, WrongTrade } from '../components/Trade';
import { Loading, LoadFailed, Meter, PageHeader, useToast } from '../components/ui';
import { rememberStep, useSetup } from '../lib/setup';
import { useOwnTimeZone } from '../lib/zones';

/** A made-up request, read and priced for real, for whoever has no file at hand yet. */
function Example({ state, onGone }: { state: 'none' | 'open' | 'gone'; onGone: () => void }) {
  const { notify } = useToast();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'open' | 'remove' | null>(null);
  const open = async () => {
    setBusy('open');
    try {
      // The request gets its number once it has been read, which takes some seconds.
      for (let i = 0; i < 20; i++) {
        const { rfqId } = await apiFetch<{ rfqId: string | null }>('/v1/settings/example', { method: 'POST' });
        if (rfqId) return navigate(`/rfq/${rfqId}`);
        await new Promise((r) => setTimeout(r, 1500));
      }
      notify('info', 'The example takes longer than usual. It will appear under Requests.');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The example could not be opened. Try again.');
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy('remove');
    try {
      await apiFetch('/v1/settings/example', { method: 'DELETE' });
      notify('success', 'The example was removed');
      onGone();
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The example was not removed. Try again.');
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="sheet px-5 py-4">
      <h2 className="font-semibold">No price list at hand? Look at an example</h2>
      <p className="mt-1 max-w-prose text-slate-700">
        We read a made-up request and draft its quote from a few made-up items. One line needs your answer. The example goes away when you add your own items.
      </p>
      {state !== 'open' && (
        <div className="mt-3">
          <TradeChoice disabled={busy !== null} />
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void open()}>
          {busy === 'open' ? 'Reading the request…' : 'Open the example'}
        </button>
        {state === 'open' && (
          <button type="button" className="btn btn-quiet" disabled={busy !== null} onClick={() => void remove()}>
            Remove the example
          </button>
        )}
      </div>
    </section>
  );
}

/** From an empty workspace to requests that arrive by themselves. */
export function SetupPage() {
  const { steps, extras, next, settled, example, reminders, isError, refetch } = useSetup();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [chosen, setChosen] = useState<string | null>(null);
  const open = chosen ?? next?.id;
  useOwnTimeZone(steps.length > 0 && !steps.some((s) => s.done));
  const again = () => void qc.invalidateQueries({ queryKey: ['setup'] });

  const change = async (body: { skip?: { id: string; skipped: boolean }; reminders?: boolean }) => {
    try {
      await apiFetch('/v1/settings/setup', { method: 'PATCH', body: JSON.stringify(body) });
      if (body.skip) setChosen(null);
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
    }
    again();
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Setup" subtitle="Three steps, and requests turn into drafted quotes. Nothing goes to a buyer until you send it." />
      <div className="page max-w-3xl space-y-5">
        {!steps.length ? (
          isError ? (
            <LoadFailed what="the steps" onRetry={() => void refetch()} />
          ) : (
            <Loading what="steps" />
          )
        ) : (
          <>
            <WrongTrade />
            <section className="sheet">
              <div className="border-b border-slate-200 px-5 py-4">
                <h2 className="mb-2 font-semibold">{next ? `${settled} of ${steps.length} done` : 'Counterdesk is ready to work'}</h2>
                <Meter value={(100 * settled) / steps.length} label="Setup progress" />
              </div>
              <ol className="divide-y divide-slate-200">
                {steps.map((s, i) => (
                  <li key={s.id}>
                    <h3>
                      <button
                        type="button"
                        aria-expanded={open === s.id}
                        onClick={() => setChosen(open === s.id ? '' : s.id)}
                        className="flex w-full items-center gap-3 px-5 py-4 text-left -outline-offset-2 hover:bg-blue-50"
                      >
                        {s.done ? (
                          <HexMark state="settled" className="h-6 w-6 shrink-0" label="Done" />
                        ) : (
                          <span
                            className={`grid h-6 w-6 shrink-0 place-items-center rounded-md text-xs font-semibold tabular-nums ${s.id === next?.id ? 'bg-blue-700 text-white' : 'bg-slate-200 text-slate-700'}`}
                          >
                            {i + 1}
                          </span>
                        )}
                        <span className={`flex-1 ${s.done || s.skipped ? 'text-slate-600' : 'font-semibold'}`}>{s.title}</span>
                        <span className="shrink-0 text-right text-xs text-slate-600">{s.done ? 'Done' : s.skipped ? 'Skipped' : s.takes}</span>
                      </button>
                    </h3>
                    {open === s.id && (
                      <div className="space-y-3 pb-5 pl-14 pr-5">
                        <p className="max-w-prose text-slate-700">{s.why}</p>
                        {s.id === 'email' && <MailInstructions />}
                        <div className="flex flex-wrap gap-2">
                          {(s.id !== 'email' || s.done) && (
                            <Link to={s.to} onClick={() => rememberStep(s.id)} className={`btn ${s.id === next?.id ? 'btn-primary' : ''}`}>
                              {s.action}
                            </Link>
                          )}
                          {s.id === 'email' && !s.done && (
                            <button type="button" className="btn btn-quiet" onClick={() => void change({ skip: { id: s.id, skipped: !s.skipped } })}>
                              {s.skipped ? 'Do this after all' : 'We add requests by hand for now'}
                            </button>
                          )}
                        </div>
                        {s.id === 'email' && !s.done && <p className="text-sm text-slate-600">This is done when the first email has come in.</p>}
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            </section>
            {!steps.find((s) => s.id === 'catalog')?.done && <Example state={example} onGone={again} />}
            {extras.length > 0 && (
              <section className="sheet">
                <h2 className="border-b border-slate-200 px-5 py-4 font-semibold">When you have time</h2>
                <ul className="divide-y divide-slate-200">
                  {extras.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3">
                      <span className="min-w-0 flex-1 basis-64">
                        <span className="font-medium">{s.title}</span>
                        <span className="block text-sm text-slate-600">{s.why}</span>
                      </span>
                      <Link to={s.to} onClick={() => rememberStep(s.id)} className="btn">
                        {s.action}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {next && (
              <label className="flex items-start gap-2 text-slate-700">
                <input type="checkbox" className="mt-1" checked={reminders} onChange={(e) => void change({ reminders: e.target.checked })} />
                Email the admins if a step is still open after a few days. Two emails at most.
              </label>
            )}
          </>
        )}
      </div>
    </div>
  );
}
