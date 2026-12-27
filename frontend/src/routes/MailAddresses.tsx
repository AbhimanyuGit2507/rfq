import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { ConfirmDialog, Modal } from '../components/Modal';
import { SectionCard, StatusBadge, useToast } from '../components/ui';

interface Mailbox {
  id: string;
  display_address: string;
  intake_address: string;
  status: string;
  last_message_at: string | null;
}

/** The company's addresses for requests, and where their copies have to go. */
export function MailAddresses() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [adding, setAdding] = useState('');
  const [editing, setEditing] = useState<{ box: Mailbox; address: string } | null>(null);
  const [removing, setRemoving] = useState<Mailbox | null>(null);
  const { data } = useQuery({ queryKey: ['mailboxes'], queryFn: () => apiFetch<{ items: Mailbox[] }>('/v1/mailboxes') });

  const send = async (path: string, init: RequestInit, done: string, otherwise: string) => {
    try {
      await apiFetch(`/v1/mailboxes${path}`, init);
      notify('success', done);
      void qc.invalidateQueries({ queryKey: ['mailboxes'] });
      void qc.invalidateQueries({ queryKey: ['setup'] });
      return true;
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : otherwise);
      return false;
    }
  };

  return (
    <SectionCard
      id="email"
      title="Email addresses"
      subtitle="Have your mail server send a copy of buyer emails to the address shown and they become requests. An ordinary forward does not work: it hides who the buyer is."
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (await send('', { method: 'POST', body: JSON.stringify({ displayAddress: adding }) }, 'Address created', 'The address was not created. Try again.')) setAdding('');
        }}
        className="mb-3 flex flex-wrap gap-2"
      >
        <input type="email" required aria-label="Address that buyers write to" placeholder="quotes@yourdistributor.com" value={adding} onChange={(e) => setAdding(e.target.value)} className="field min-w-0 flex-1" />
        <button type="submit" className="btn btn-primary">
          <Plus className="h-3.5 w-3.5" /> Create address
        </button>
      </form>
      <div className="divide-y divide-slate-100">
        {data?.items.map((m) => (
          <div key={m.id} className="py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <strong className="break-all">{m.display_address}</strong> goes to <code className="break-all font-sans text-blue-700">{m.intake_address}</code>
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <StatusBadge value={m.status === 'active' && !m.last_message_at ? 'no_mail_yet' : m.status} />
                <button type="button" className="btn" aria-label={`Edit ${m.display_address}`} onClick={() => setEditing({ box: m, address: m.display_address })}>
                  Edit
                </button>
                {!m.last_message_at && (
                  <button type="button" className="btn" aria-label={`Remove ${m.display_address}`} onClick={() => setRemoving(m)}>
                    Remove
                  </button>
                )}
              </span>
            </div>
            {m.status === 'needs_redirect_fix' && (
              <p className="mt-1 max-w-prose text-slate-700">The last email was an ordinary forward, so we could not see who the buyer is. Change it to a mail server rule. This note goes away with the next email that arrives as it should.</p>
            )}
          </div>
        ))}
      </div>
      <p className="mt-2">
        <Link to="/onboarding" className="link">
          Steps for Microsoft 365 and Google Workspace
        </Link>
      </p>

      {editing && (
        <Modal open onClose={() => setEditing(null)} title="Change the address" subtitle="Where the copies go stays the same.">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (await send(`/${editing.box.id}`, { method: 'PATCH', body: JSON.stringify({ displayAddress: editing.address }) }, 'Address changed', 'The address was not changed. Try again.')) setEditing(null);
            }}
            className="space-y-4"
          >
            <label className="block">
              <span className="label">Address that buyers write to</span>
              <input autoFocus type="email" required className="field" value={editing.address} onChange={(e) => setEditing({ ...editing, address: e.target.value })} />
            </label>
            <button type="submit" className="btn btn-primary">
              Save address
            </button>
          </form>
        </Modal>
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.display_address}?`}
          text="Copies sent to its Counterdesk address are no longer read. If your mail server has a rule for it, remove that too."
          action="Remove address"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            if (await send(`/${removing.id}`, { method: 'DELETE' }, 'Address removed', 'The address was not removed. Try again.')) setRemoving(null);
          }}
        />
      )}
    </SectionCard>
  );
}
