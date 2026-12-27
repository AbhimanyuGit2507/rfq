import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ConfirmDialog } from '../components/Modal';
import { EmptyState, Loading, PageHeader, SectionCard } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { call } from './data';
import { Field, useAct } from './parts';

interface Update {
  id: string;
  subject: string;
  status: 'sending' | 'sent' | 'stopped';
  stoppedWhy: string | null;
  sent: number;
  failed: number;
  createdAt: string;
  by: string | null;
}
interface Overview {
  missing: string[];
  confirmed: number;
  waiting: number;
  items: Update[];
}
const EMPTY = { subject: '', body: '', linkLabel: '', linkUrl: '' };
const people = (n: number) => (n === 1 ? 'one person' : `${n.toLocaleString()} people`);

export function UpdatesPage() {
  const { data, error, refetch } = useQuery({
    queryKey: ['operator', 'updates'],
    queryFn: () => call<Overview>('/updates'),
    // Counts up while one is going out.
    refetchInterval: (q) => (q.state.data?.items.some((u) => u.status === 'sending') ? 3_000 : false),
  });
  return (
    <>
      <PageHeader title="Product updates" subtitle="Emails about new features, for people who asked for them and confirmed it." />
      <div className="page space-y-6">
        {!data && error && (
          <EmptyState
            title="Updates could not be loaded"
            action={
              <button type="button" className="btn" onClick={() => void refetch()}>
                Try again
              </button>
            }
          />
        )}
        {!data && !error && <Loading what="updates" />}
        {data && (
          <>
            {data.missing.length > 0 && (
              <div role="alert" className="rounded-xl bg-amber-200 px-5 py-4">
                <p className="font-semibold">Nobody can sign up or get updates yet</p>
                <p>Add {data.missing.join(', ')} to the server’s settings and start it again. Each update has to name your company and its postal address.</p>
              </div>
            )}
            <p>
              <span className="font-semibold">{data.confirmed.toLocaleString()} confirmed</span>
              {data.waiting > 0 && `, ${data.waiting.toLocaleString()} not confirmed yet`}
            </p>
            <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <Write to={data.confirmed} closed={data.missing.length > 0} />
              <Forget />
            </div>
            <Past items={data.items} />
          </>
        )}
      </div>
    </>
  );
}

function Write({ to, closed }: { to: number; closed: boolean }) {
  const [text, setText] = useState(EMPTY);
  const [sure, setSure] = useState(false);
  const test = useAct(() => call<{ sentTo: string }>('/updates/test', 'POST', text), (r) => `A test is on its way to ${r.sentTo}`);
  const send = useAct(() => call('/updates', 'POST', text), 'The update is being sent', () => setText(EMPTY));
  const field = (name: keyof typeof EMPTY) => ({ value: text[name], onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText({ ...text, [name]: e.target.value }), className: 'field' });
  const ready = Boolean(text.subject.trim() && text.body.trim() && Boolean(text.linkLabel.trim()) === Boolean(text.linkUrl.trim()));
  return (
    <SectionCard title="Write an update">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          setSure(true);
        }}
      >
        <Field label="Subject">
          <input {...field('subject')} required maxLength={150} />
        </Field>
        <Field label="Text" hint="An empty line starts a new paragraph. The company’s address and the link to stop the emails are added by themselves.">
          <textarea {...field('body')} required rows={9} maxLength={10_000} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Button text (optional)">
            <input {...field('linkLabel')} maxLength={60} placeholder="See what is new" />
          </Field>
          <Field label="Button link">
            <input {...field('linkUrl')} type="url" maxLength={500} pattern="https://.*" title="Starts with https://" placeholder="https://" />
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn" disabled={!ready || closed || test.isPending} onClick={() => test.mutate()}>
            Send me a test
          </button>
          <button type="submit" className="btn btn-primary" disabled={!ready || closed || to === 0 || send.isPending}>
            Send to {people(to)}
          </button>
        </div>
      </form>
      {sure && (
        <ConfirmDialog
          title={`Send this to ${people(to)}?`}
          text={`“${text.subject.trim()}” goes out at once. You can stop it on this page, but not take back what was sent.`}
          action="Send the update"
          onClose={() => setSure(false)}
          onConfirm={async () => {
            setSure(false);
            await send.mutateAsync().catch(() => undefined);
          }}
        />
      )}
    </SectionCard>
  );
}

function Forget() {
  const [email, setEmail] = useState('');
  const forget = useAct(() => call('/updates/subscribers', 'DELETE', { email }), 'The address is deleted', () => setEmail(''));
  return (
    <SectionCard title="Delete an address" subtitle="When somebody asks for their details to be deleted. To stop updates, the link in each email is enough.">
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          forget.mutate();
        }}
      >
        <div className="flex-1">
          <Field label="Email address">
            <input type="email" required maxLength={254} className="field" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
        </div>
        <button type="submit" className="btn py-2.5" disabled={forget.isPending || !email.trim()}>
          Delete
        </button>
      </form>
    </SectionCard>
  );
}

function Past({ items }: { items: Update[] }) {
  const stop = useAct((id: string) => call(`/updates/${id}/stop`, 'POST'), 'Stopped');
  const resume = useAct((id: string) => call(`/updates/${id}/resume`, 'POST'), 'Sending goes on');
  if (items.length === 0) return <EmptyState title="No updates sent yet" />;
  const state = (u: Update) =>
    `${u.status === 'sending' ? `Being sent, ${u.sent.toLocaleString()} so far` : u.status === 'sent' ? `Sent to ${people(u.sent)}` : `Stopped after ${u.sent.toLocaleString()}`}${u.failed ? `, ${u.failed.toLocaleString()} failed` : ''}`;
  return (
    <section>
      <h2 className="mb-2 font-semibold">Sent updates</h2>
      <ul className="sheet divide-y divide-slate-200">
        {items.map((u) => (
          <li key={u.id} className="flex flex-wrap items-center gap-x-8 gap-y-2 px-5 py-3">
            <div className="min-w-60 flex-1">
              <p className="font-semibold">{u.subject}</p>
              <p className="text-slate-600">
                {formatDateTime(u.createdAt)}
                {u.by && ` by ${u.by}`}. {state(u)}.
              </p>
              {u.stoppedWhy && <p className="text-red-700">{u.stoppedWhy}</p>}
            </div>
            {u.status === 'sending' && (
              <button type="button" className="btn" disabled={stop.isPending} onClick={() => stop.mutate(u.id)}>
                Stop
              </button>
            )}
            {u.status === 'stopped' && (
              <button type="button" className="btn" disabled={resume.isPending} onClick={() => resume.mutate(u.id)}>
                Send the rest
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
