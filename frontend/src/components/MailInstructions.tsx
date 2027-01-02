import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { Loading, LoadFailed, useToast } from './ui';

/** What the person who looks after the company's email has to do, for the two systems most companies use. */
export function MailInstructions() {
  const { notify } = useToast();
  const [system, setSystem] = useState<'microsoft' | 'google'>('microsoft');
  const { data, isError, refetch } = useQuery({
    queryKey: ['mailboxes'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; display_address: string; intake_address: string; status: string }> }>('/v1/mailboxes'),
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const boxes = data?.items ?? [];
  const box = boxes.find((b) => b.id === chosen) ?? boxes.at(-1);
  if (!data) return isError ? <LoadFailed what="your email address" onRetry={() => void refetch()} /> : <Loading what="your email address" />;
  if (!box) return <FirstAddress />;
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
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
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

/** Before the first address there is nothing to copy the emails to. */
function FirstAddress() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch('/v1/mailboxes', { method: 'POST', body: JSON.stringify({ displayAddress: address }) });
      await qc.invalidateQueries({ queryKey: ['mailboxes'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The address was not saved. Try again.');
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void add(e)}>
      <label className="block max-w-md">
        <span className="label">Which address do your buyers write to?</span>
        <input type="email" required className="field" placeholder="quotes@yourcompany.com" value={address} onChange={(e) => setAddress(e.target.value)} />
      </label>
      <button type="submit" disabled={busy} className="btn btn-primary mt-3">
        Show me the steps
      </button>
    </form>
  );
}
