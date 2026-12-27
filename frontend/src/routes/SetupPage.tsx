import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { isOptionalStep } from '@cd/contracts';
import { Copy } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { HexMark } from '../components/HexMark';
import { Loading, LoadFailed, Meter, PageHeader, useToast } from '../components/ui';
import { PRODUCTS } from '../lib/words';
import { rememberStep, useSetup } from '../lib/setup';

/** What the person who looks after the company's email has to do, for the two systems most companies use. */
function MailInstructions() {
  const { notify } = useToast();
  const [system, setSystem] = useState<'microsoft' | 'google'>('microsoft');
  const { data } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; display_address: string; intake_address: string; status: string }> }>('/v1/mailboxes'),
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const boxes = data?.items ?? [];
  const box = boxes.find((b) => b.id === chosen) ?? boxes.at(-1);
  if (!box) return null;
  const steps = {
    microsoft: [
      'Open the Exchange admin center and go to Mail flow, then Rules.',
      'Add a rule and choose Create a new rule.',
      `Apply this rule if: The recipient, is this person, ${box.display_address}`,
      `Do the following: Add recipients, to the Bcc box, ${box.intake_address}`,
      'Save the rule, open it and turn it on. New rules start turned off, and a change can take half an hour to work.',
    ],
    google: [
      'Open the Google Admin console and go to Apps, Google Workspace, Gmail, then Routing.',
      `Add a rule for inbound messages, and limit it to the recipient ${box.display_address}`,
      `Choose Modify message, then Add more recipients, and add ${box.intake_address}`,
      'Save. A change can take a while to work.',
    ],
  }[system];
  const text = [
    `Please send a copy of every email to ${box.display_address} to ${box.intake_address}, so that Counterdesk can draft the quotes.`,
    'The mailbox keeps every email as before.',
    '',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    `To check it, write to ${box.display_address} from a private address. The request in Counterdesk has to show that private address as the sender.`,
    '',
    'Please do not use a forward from the mailbox itself. It replaces the sender, and we could no longer see who the buyer is.',
  ].join('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify('success', 'Instructions copied');
    } catch {
      notify('info', 'Copying is blocked here. Select the text and copy it.');
    }
  };
  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
      {box.status === 'needs_redirect_fix' && (
        <p role="alert" className="mb-3 rounded-lg bg-amber-200 px-3 py-2">
          The last email came in as an ordinary forward from {box.display_address}, so we cannot see who the buyer is. Use the steps below instead of the forward.
        </p>
      )}
      {boxes.length > 1 && (
        <label className="mb-2 flex flex-wrap items-center gap-2">
          Steps for
          <select value={box.id} onChange={(e) => setChosen(e.target.value)} className="field w-auto max-w-full py-1.5">
            {boxes.map((b) => (
              <option key={b.id} value={b.id}>
                {b.display_address}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="flex flex-wrap items-center gap-2">
        Your email is with
        <select value={system} onChange={(e) => setSystem(e.target.value as typeof system)} className="field w-auto py-1.5">
          <option value="microsoft">Microsoft 365</option>
          <option value="google">Google Workspace</option>
        </select>
      </label>
      <p className="mt-3 whitespace-pre-line break-words">{text}</p>
      <button type="button" className="btn mt-3" onClick={() => void copy()}>
        <Copy className="h-3.5 w-3.5" /> Copy for your email administrator
      </button>
    </div>
  );
}

/** A made-up request, read and priced for real, for whoever has no file at hand yet. */
function Example({ state, onGone }: { state: 'none' | 'open' | 'gone'; onGone: () => void }) {
  const { notify } = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<'open' | 'remove' | null>(null);
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<{ vertical_pack: string }>('/v1/settings') });
  const [picked, setPicked] = useState<string | null>(null);
  const products = picked ?? settings?.vertical_pack ?? 'fasteners';
  const open = async () => {
    setBusy('open');
    try {
      if (settings && products !== settings.vertical_pack) {
        await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ verticalPack: products }) });
        void qc.invalidateQueries({ queryKey: ['settings'] });
      }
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
    <section className="sheet max-w-3xl px-5 py-4">
      <h2 className="font-semibold">See an example first</h2>
      <p className="mt-1 max-w-prose text-slate-700">
        We read a made-up request and draft its quote from a few made-up items. One line needs your answer. The example goes away when you add your own items.
      </p>
      {state !== 'open' && (
        <label className="mt-3 flex flex-wrap items-center gap-2">
          You sell
          <select value={products} disabled={busy !== null} onChange={(e) => setPicked(e.target.value)} className="field w-auto py-1.5">
            {PRODUCTS.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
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

/** From an empty workspace to the first real quote, the quickest way to seeing it work first. */
export function SetupPage() {
  const { steps, next, settled, example, reminders, isError, refetch } = useSetup();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [chosen, setChosen] = useState<string | null>(null);
  const open = chosen ?? next?.id;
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
      <PageHeader title="Setup" subtitle="Work through these steps in order. Nothing goes to a buyer until you send a quote." />
      <div className="page space-y-5">
        {!steps.length ? (
          isError ? (
            <LoadFailed what="the steps" onRetry={() => void refetch()} />
          ) : (
            <Loading what="steps" />
          )
        ) : (
          <>
            {!steps.find((s) => s.id === 'catalog')?.done && <Example state={example} onGone={again} />}
            <section className="sheet max-w-3xl">
              <div className="border-b border-slate-200 px-5 py-4">
                <h2 className="mb-2 font-semibold">{next ? `${settled} of ${steps.length} done` : 'Everything is ready'}</h2>
                <Meter value={(100 * settled) / steps.length} label="Setup progress" />
              </div>
              <ol className="divide-y divide-slate-200">
                {steps.map((s) => {
                  const over = s.done || s.skipped;
                  return (
                    <li key={s.id}>
                      <h3>
                        <button
                          type="button"
                          aria-expanded={open === s.id}
                          onClick={() => setChosen(open === s.id ? '' : s.id)}
                          className="flex w-full items-center gap-3 px-5 py-3.5 text-left -outline-offset-2 hover:bg-blue-50"
                        >
                          {s.done || s.id === next?.id ? (
                            <HexMark state={s.done ? 'settled' : 'open'} className="h-5 w-5 shrink-0" label={s.done ? 'Done' : 'Next'} />
                          ) : (
                            // Later steps wait their turn, so they do not ask for attention yet.
                            <span aria-hidden="true" className="grid w-5 shrink-0 place-items-center">
                              <span className="h-2 w-2 rounded-full bg-slate-300" />
                            </span>
                          )}
                          <span className={`flex-1 ${over ? 'text-slate-600' : 'font-semibold'}`}>{s.title}</span>
                          <span className="shrink-0 text-right text-xs text-slate-600">{s.done ? 'Done' : s.skipped ? 'Skipped' : s.takes}</span>
                        </button>
                      </h3>
                      {open === s.id && (
                        <div className="pb-5 pl-13 pr-5">
                          <p className="max-w-prose text-slate-700">{s.why}</p>
                          {s.id === 'email' && <MailInstructions />}
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Link to={s.to} onClick={() => rememberStep(s.id)} className={`btn ${s.id === next?.id && s.id !== 'email' ? 'btn-primary' : ''}`}>
                              {s.action}
                            </Link>
                            {!s.done && isOptionalStep(s.id) && (
                              <button type="button" className="btn btn-quiet" onClick={() => void change({ skip: { id: s.id, skipped: !s.skipped } })}>
                                {s.skipped ? 'Do this after all' : 'Skip this step'}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            </section>
            {next && (
              <label className="flex max-w-3xl items-start gap-2 text-slate-700">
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
