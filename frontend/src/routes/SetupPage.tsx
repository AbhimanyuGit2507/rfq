import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Copy } from 'lucide-react';
import { apiFetch } from '../api/client';
import { HexMark } from '../components/HexMark';
import { Loading, Meter, PageHeader, useToast } from '../components/ui';
import { useSetup } from '../lib/setup';

/** What the person who looks after the company's email has to do, for the two systems most companies use. */
function MailInstructions() {
  const { notify } = useToast();
  const [system, setSystem] = useState<'microsoft' | 'google'>('microsoft');
  const { data } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () => apiFetch<{ items: Array<{ display_address: string; intake_address: string }> }>('/v1/mailboxes'),
  });
  const box = data?.items[0];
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
      <label className="flex flex-wrap items-center gap-2">
        Your email is with
        <select value={system} onChange={(e) => setSystem(e.target.value as typeof system)} className="field w-auto py-1.5">
          <option value="microsoft">Microsoft 365</option>
          <option value="google">Google Workspace</option>
        </select>
      </label>
      <p className="mt-3 whitespace-pre-line break-words">{text}</p>
      <button type="button" className="btn mt-3" onClick={() => void copy()}>
        <Copy className="h-3.5 w-3.5" /> Copy for whoever looks after your email
      </button>
    </div>
  );
}

/** From an empty workspace to the first real quote, the quickest way to seeing it work first. */
export function SetupPage() {
  const { steps } = useSetup();
  const [chosen, setChosen] = useState<string | null>(null);
  const done = steps.filter((s) => s.done).length;
  const next = steps.find((s) => !s.done);
  const open = chosen ?? next?.id;

  return (
    <div className="min-h-full">
      <PageHeader title="Setup" subtitle="In this order you see your first quote soonest. Buyers notice nothing until you send one." />
      <div className="page">
        {!steps.length ? (
          <Loading what="steps" />
        ) : (
          <section className="sheet max-w-3xl">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="mb-2 font-semibold">{next ? `${done} of ${steps.length} done` : 'Everything is ready'}</h2>
              <Meter value={(100 * done) / steps.length} label="Setup progress" />
            </div>
            <ol className="divide-y divide-slate-200">
              {steps.map((s) => (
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
                      <span className={`flex-1 ${s.done ? 'text-slate-600' : 'font-semibold'}`}>{s.title}</span>
                      <span className="shrink-0 text-xs text-slate-600">{s.done ? 'Done' : s.takes}</span>
                    </button>
                  </h3>
                  {open === s.id && (
                    <div className="pb-5 pl-13 pr-5">
                      <p className="max-w-prose text-slate-700">{s.why}</p>
                      {s.id === 'email' && <MailInstructions />}
                      <Link to={s.to} className={`btn mt-3 ${s.id === next?.id && s.id !== 'email' ? 'btn-primary' : ''}`}>
                        {s.action}
                      </Link>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
    </div>
  );
}
