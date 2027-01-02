import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from './Modal';
import { useToast } from './ui';

/** The email as it will go, to read and change first. The PDF and the buyer's link are added by the server. */
export function SendEmailModal({
  quotationId,
  from,
  open,
  onClose,
  onByHand,
}: {
  quotationId: string;
  from: string;
  open: boolean;
  onClose: () => void;
  /** For a quote that goes, or went, by phone, a portal or another mailbox. */
  onByHand?: () => void;
}) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [form, setForm] = useState({ to: '', subject: '', body: '' });
  const [key, setKey] = useState('');
  const [sending, setSending] = useState(false);
  const { data: draft, isError, refetch } = useQuery({
    queryKey: ['email-draft', quotationId],
    queryFn: () => apiFetch<{ to: string; subject: string; body: string }>(`/v1/quotes/${quotationId}/email-draft`),
    enabled: open,
    gcTime: 0,
    staleTime: Infinity,
  });

  useEffect(() => {
    if (open) setKey(crypto.randomUUID());
  }, [open]);
  useEffect(() => {
    if (draft) setForm(draft);
  }, [draft]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    try {
      await apiFetch(`/v1/quotes/${quotationId}/send-email`, {
        method: 'POST',
        body: JSON.stringify({ ...form, idempotencyKey: key }),
      });
      notify('success', `Sent to ${form.to}`);
      onClose();
      void qc.invalidateQueries({ queryKey: ['quote', quotationId] });
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The email was not sent. Try again.');
      void qc.invalidateQueries({ queryKey: ['mail'] });
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Send the quote" subtitle={`From ${from}, with the PDF attached.`} maxWidthClass="max-w-2xl">
      {!draft && isError ? (
        <div role="alert" className="text-sm">
          The email could not be written. Nothing was sent.
          <button type="button" className="btn ml-3" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      ) : !draft ? (
        <p className="text-sm text-slate-600">Writing the email…</p>
      ) : (
        <form onSubmit={send} className="space-y-3 text-sm">
          <label className="block">
            <span className="label">To</span>
            <input type="email" required className="field w-full" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} />
          </label>
          <label className="block">
            <span className="label">Subject</span>
            <input required className="field w-full" value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} />
          </label>
          <label className="block">
            <span className="label">Message</span>
            <textarea required rows={10} className="field w-full" value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          </label>
          <p className="text-slate-600">{'{link}'} becomes the buyer’s private page, where they can accept or ask a question.</p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {onByHand && (
              <button type="button" className="link mr-auto" onClick={onByHand}>
                Send it another way
              </button>
            )}
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={sending}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
