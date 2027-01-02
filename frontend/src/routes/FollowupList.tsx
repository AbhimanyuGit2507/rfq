import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CalendarClock, Copy } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { useAuth } from '../lib/auth';
import { Modal, Problem } from '../components/Modal';
import { EmptyState, Listed, StatusBadge, useToast } from '../components/ui';
import { daysText, formatDate, formatMoney } from '../lib/format';
import { useList } from '../lib/list';
import { useMail } from '../lib/mail';

/** Why the reminders for a quote stopped. */
const STOPPED: Record<string, string> = {
  buyer_replied: 'The buyer answered',
  quote_revised: 'The quote was revised',
  po_linked: 'The buyer ordered',
  buyer_accepted_link: 'The buyer accepted the quote',
  outcome_set: 'The quote was decided',
};

const SHOW = [
  { id: 'drafted', label: 'Ready to send' },
  { id: 'scheduled', label: 'Scheduled' },
  { id: 'sent', label: 'Sent' },
  { id: 'cancelled', label: 'Stopped' },
  { id: '', label: 'All' },
] as const;
type FollowupFilter = (typeof SHOW)[number]['id'];

const DONE = { skip: 'Follow-up skipped', 'mark-sent': 'Marked as sent' };

interface Followup {
  id: string;
  quotation_id: string;
  step: number;
  due_at: string;
  status: string;
  cancelled_reason: string | null;
  draft_subject: string | null;
  draft_body: string | null;
  quoteNumber: string | null;
  customerName: string | null;
  total: string | null;
}

/** Reminders for quotes the buyer has not answered. */
export function FollowupList() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const canSend = can('quote:send');
  const days = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<{ followup_days: number[] }>('/v1/settings') }).data?.followup_days;
  const canEdit = can('quote:edit');
  const [filter, setFilter] = useState<FollowupFilter>('drafted');
  const list = useList<Followup>(['followups', filter], `/v1/followups${filter ? `?status=${filter}` : ''}`);
  const [editing, setEditing] = useState<Followup | null>(null);

  const { data: mail } = useMail();
  const mailbox = mail?.account?.status === 'connected';
  const [sending, setSending] = useState<string | null>(null);

  const sendNow = async (id: string) => {
    setSending(id);
    try {
      await apiFetch(`/v1/followups/${id}/send`, { method: 'POST' });
      notify('success', 'Follow-up sent');
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The follow-up was not sent. Try again.');
    } finally {
      setSending(null);
    }
  };

  const act = async (id: string, action: keyof typeof DONE) => {
    try {
      await apiFetch(`/v1/followups/${id}/${action}`, { method: 'POST' });
      notify('success', DONE[action]);
      void qc.invalidateQueries({ queryKey: ['followups'] });
    } catch (e) {
      notify('error', e instanceof ApiError ? e.message : 'The follow-up was not changed. Try again.');
    }
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <p className="mr-auto max-w-prose text-slate-600">
          {days?.length === 0 ? 'No reminder emails are drafted. A manager can turn them on under Settings, Quoting.' : `Reminder emails drafted ${days ? daysText(days) : 'after a quote is sent'}. They stop when the buyer replies or orders.`}
        </p>
        <select aria-label="Show" className="field w-auto py-1.5" value={filter} onChange={(e) => setFilter(e.target.value as FollowupFilter)}>
          {SHOW.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
        <Listed
          list={list}
          what="follow-ups"
          empty={
          <EmptyState
            icon={CalendarClock}
            title={filter === 'drafted' ? 'Nothing to send' : 'No follow-ups here'}
            description="Mark a quote as sent and its follow-ups are scheduled for you."
          />
          }
        >
          {(items) => (
          <ul className="sheet divide-y divide-slate-200">
            {items.map((f) => {
              const open = f.status === 'drafted' || f.status === 'scheduled';
              return (
                <li key={f.id} className="px-4 py-4 sm:px-5">
                  <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                    <div className="min-w-0">
                      <Link to={`/quote/${f.quotation_id}/preview`} className="link font-semibold">
                        {f.quoteNumber ?? 'Open the quote'}
                      </Link>
                      <span className="ml-2">{f.customerName}</span>
                      <span className="block text-xs text-slate-600">
                        {f.total && `${formatMoney(f.total)}, `}day {f.step} after sending, {f.status === 'sent' ? 'was due' : 'due'} {formatDate(f.due_at)}
                        {f.status === 'cancelled' && f.cancelled_reason && `. ${STOPPED[f.cancelled_reason] ?? 'Stopped by hand'}.`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!open || f.status === 'scheduled' ? <StatusBadge value={f.status} /> : null}
                      {f.status === 'drafted' && canEdit && (
                        <button type="button" onClick={() => setEditing(f)} className="btn btn-quiet">
                          Edit
                        </button>
                      )}
                      {open && canSend && (
                        <button type="button" onClick={() => void act(f.id, 'skip')} className="btn btn-quiet">
                          Skip
                        </button>
                      )}
                      {f.draft_body && (
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(`${f.draft_subject ?? ''}\n\n${f.draft_body ?? ''}`);
                            notify('success', 'Follow-up copied');
                          }}
                          className="btn"
                        >
                          <Copy className="h-3.5 w-3.5" /> Copy
                        </button>
                      )}
                      {open && canSend && (
                        <button type="button" onClick={() => void act(f.id, 'mark-sent')} className="btn">
                          Mark as sent
                        </button>
                      )}
                      {f.status === 'drafted' && canSend && mailbox && (
                        <button type="button" disabled={sending === f.id} onClick={() => void sendNow(f.id)} className="btn btn-primary">
                          {sending === f.id ? 'Sending…' : 'Send now'}
                        </button>
                      )}
                    </div>
                  </div>
                  {f.draft_subject && (
                    <div className="mt-3 border-l-2 border-blue-200 pl-4">
                      <div className="font-semibold">{f.draft_subject}</div>
                      <div className="mt-1 max-w-prose whitespace-pre-wrap text-slate-700">{f.draft_body}</div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          )}
        </Listed>
      {editing && <FollowupText followup={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

/** The wording of one reminder, before it goes out. */
function FollowupText({ followup, onClose }: { followup: Followup; onClose: () => void }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [subject, setSubject] = useState(followup.draft_subject ?? '');
  const [body, setBody] = useState(followup.draft_body ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch(`/v1/followups/${followup.id}`, { method: 'PATCH', body: JSON.stringify({ subject, body }) });
      notify('success', 'Follow-up saved');
      void qc.invalidateQueries({ queryKey: ['followups'] });
      onClose();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The text was not saved. Check your connection and try again.');
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Follow-up on ${followup.quoteNumber ?? 'the quote'}`} maxWidthClass="max-w-2xl">
      <Problem text={problem} />
      <form onSubmit={(e) => void save(e)} className="space-y-4">
        <label className="block">
          <span className="label">Subject</span>
          <input required maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} className="field" />
        </label>
        <label className="block">
          <span className="label">Message</span>
          <textarea required rows={10} maxLength={10_000} value={body} onChange={(e) => setBody(e.target.value)} className="field" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
