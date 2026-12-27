import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { ROLE_WORDS, type UserRole } from '@cd/contracts';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { DataTable, Loading, PageHeader, SectionCard, StatusBadge, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDateTime, formatRelativeAge } from '../lib/format';
import { readAddresses } from '../lib/people';

interface Person {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: 'active' | 'invited' | 'disabled';
  last_active_at: string | null;
  two_step: boolean;
  invite_expires_at: string | null;
  open_requests: number;
  exceptions: number;
  customers: number;
  /** Our last email to them came back. */
  email_bounced: boolean;
}
interface PasswordLink {
  url: string;
  expiresAt: string;
}
interface Invited {
  email: string;
  ok: boolean;
  name?: string;
  error?: string;
  emailed?: boolean;
  passwordLink?: PasswordLink | null;
}

const ROLES = Object.entries(ROLE_WORDS) as Array<[UserRole, (typeof ROLE_WORDS)[UserRole]]>;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const workOf = (p: Person) =>
  [p.open_requests && plural(p.open_requests, 'open request'), p.customers && plural(p.customers, 'customer'), p.exceptions && plural(p.exceptions, 'exception')].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');

/** Runs one change, says how it went, and reads the list again. */
function useChange() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async <T,>(fn: () => Promise<T>, said?: string | ((res: T) => string)): Promise<T | undefined> => {
    setBusy(true);
    try {
      const res = await fn();
      if (said) notify('success', typeof said === 'string' ? said : said(res));
      return res;
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
      return undefined;
    } finally {
      setBusy(false);
      for (const key of ['users', 'team', 'settings', 'setup', 'rfqs', 'customers']) void qc.invalidateQueries({ queryKey: [key] });
    }
  };
  return { busy, run };
}

const send = <T,>(path: string, method: string, body?: unknown) =>
  apiFetch<T>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** A link that lets someone in. Shown once, for when this server cannot send email or the email does not arrive. */
function LinkToPassOn({ link, name }: { link: PasswordLink; name: string }) {
  const { notify } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.url);
      notify('success', 'Link copied');
    } catch {
      notify('info', 'Copying is blocked here. Select the link and copy it.');
    }
  };
  return (
    <div>
      <p className="font-semibold">Send this link to {name}</p>
      <p className="text-slate-700">
        It works once, until {formatDateTime(link.expiresAt)}. Whoever has it can sign in as {name}, so send it to them only.
      </p>
      <div className="mt-2 flex gap-2">
        <input readOnly aria-label={`Link for ${name}`} value={link.url} onFocus={(e) => e.target.select()} className="field text-xs" />
        <button type="button" onClick={() => void copy()} className="btn shrink-0">
          <Copy className="h-3.5 w-3.5" /> Copy link
        </button>
      </div>
    </div>
  );
}

function Invite({ onDone }: { onDone: () => void }) {
  const { busy, run } = useChange();
  const [text, setText] = useState('');
  const [role, setRole] = useState<UserRole>('rep');
  const [results, setResults] = useState<Invited[] | null>(null);
  const { people, unreadable } = readAddresses(text);

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await run(() => send<{ items: Invited[] }>('/v1/users/invite', 'POST', { role, people }));
    if (res) setResults(res.items);
  };

  if (results) {
    const mailed = results.filter((r) => r.ok && r.emailed);
    const links = results.filter((r) => r.ok && !r.emailed && r.passwordLink);
    const refused = results.filter((r) => !r.ok);
    return (
      <div role="status" className="space-y-4">
        {mailed.length > 0 && <p>An invitation is on its way to {mailed.map((r) => r.email).join(', ')}.</p>}
        {links.length > 0 && <p>This server does not send email, so pass each link on yourself. The links are not shown again.</p>}
        {links.map((r) => (
          <LinkToPassOn key={r.email} link={r.passwordLink!} name={r.name ?? r.email} />
        ))}
        {refused.length > 0 && (
          <ul className="space-y-1 rounded-lg bg-red-50 px-3 py-2 text-red-800">
            {refused.map((r) => (
              <li key={r.email}>
                {r.email} was not invited. {r.error}.
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setResults(null);
              setText('');
            }}
          >
            Invite more
          </button>
          <button type="button" className="btn btn-primary" onClick={onDone}>
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void invite(e)} className="space-y-4">
      <div>
        <label className="label" htmlFor="invite-emails">
          Work emails
        </label>
        <textarea
          id="invite-emails"
          rows={3}
          required
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={'dana@yourcompany.com\nBob Lee <bob@yourcompany.com>'}
          aria-describedby="invite-help"
          className="field"
        />
        <p id="invite-help" className={`mt-1 text-xs ${unreadable.length ? 'text-red-700' : 'text-slate-600'}`}>
          {unreadable.length ? `Not an email address: ${unreadable.join(', ')}` : 'One on each line, or pasted from your address book.'}
        </p>
      </div>
      <fieldset>
        <legend className="label">Role</legend>
        <div className="divide-y divide-slate-200 rounded-lg border border-slate-300">
          {ROLES.map(([value, words]) => (
            <label key={value} className="flex cursor-pointer items-start gap-2.5 px-3 py-2.5 has-[:checked]:bg-blue-50">
              <input type="radio" name="role" value={value} checked={role === value} onChange={() => setRole(value)} className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                <span className="font-semibold">{words.name}</span>
                <span className="block text-slate-600">{words.can}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onDone} className="btn">
          Cancel
        </button>
        <button type="submit" disabled={busy || !people.length || unreadable.length > 0} className="btn btn-primary">
          {busy ? 'Inviting…' : people.length > 1 ? `Invite ${people.length} people` : 'Invite'}
        </button>
      </div>
    </form>
  );
}

function TakeOver({ id, label, person, everyone, value, onChange }: { id: string; label: string; person: Person; everyone: Person[]; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <select id={id} required value={value} onChange={(e) => onChange(e.target.value)} className="field">
        <option value="" disabled>
          Choose
        </option>
        {everyone
          .filter((p) => p.id !== person.id && p.status === 'active' && p.role !== 'readonly')
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        <option value="nobody">Unassigned. Every rep sees the requests.</option>
      </select>
    </div>
  );
}

/** Everything an admin can do about one person who has joined. */
function EditPerson({ person, everyone, isMe, onDone }: { person: Person; everyone: Person[]; isMe: boolean; onDone: () => void }) {
  const { busy, run } = useChange();
  const [name, setName] = useState(person.name);
  const [role, setRole] = useState(person.role);
  const [doing, setDoing] = useState<'hand-over' | 'block' | 'phone' | null>(null);
  const [to, setTo] = useState('');
  const [password, setPassword] = useState('');
  const [link, setLink] = useState<PasswordLink | null>(null);
  const work = workOf(person);
  const stopsQuoting = role === 'readonly' && person.role !== 'readonly' && Boolean(work);
  const heir = to === 'nobody' || !to ? null : to;
  const path = `/v1/users/${person.id}`;
  const finish = async (what: Promise<unknown>) => {
    if (await what) onDone();
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void finish(run(() => send(path, 'PATCH', { name, ...(isMe ? {} : { role }), ...(stopsQuoting ? { handOverTo: heir } : {}) }), 'Saved'));
  };
  const act = (e: React.FormEvent) => {
    e.preventDefault();
    if (doing === 'phone')
      return void finish(run(() => send(`${path}/two-step/reset`, 'POST', { password }), `${person.name} can sign in with the password alone`));
    if (doing === 'hand-over')
      return void finish(
        run(() => send(`${path}/hand-over`, 'POST', { to: heir }), `Moved ${work}`),
      );
    void finish(run(() => send(path, 'PATCH', { status: 'disabled', handOverTo: heir }), `${person.name} can no longer sign in`));
  };

  if (doing)
    return (
      <form onSubmit={act} className="space-y-4">
        {doing === 'phone' ? (
          <>
            <p className="text-slate-700">Only do this when you are sure it is them asking. They then sign in with the password alone, and get an email about it.</p>
            <div>
              <label className="label" htmlFor="own-password">
                Your own password
              </label>
              <input id="own-password" type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="field" />
            </div>
          </>
        ) : (
          <>
            <p className="text-slate-700">
              {doing === 'block' && `${person.name} is signed out everywhere at once and cannot come back in. Their quotes stay. `}
              {work ? `They have ${work}.` : 'They have no open work.'}
            </p>
            {work && <TakeOver id="take-over" label="Reassign to" person={person} everyone={everyone} value={to} onChange={setTo} />}
          </>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={() => setDoing(null)} className="btn">
            Back
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            {doing === 'phone' ? 'Reset two-factor authentication' : doing === 'block' ? 'Block sign-in' : 'Reassign'}
          </button>
        </div>
      </form>
    );

  return (
    <div className="space-y-5">
      <form onSubmit={save} className="space-y-4">
        <div>
          <label className="label" htmlFor="edit-name">
            Name
          </label>
          <input id="edit-name" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} className="field" />
        </div>
        <div>
          <label className="label" htmlFor="edit-role">
            Role
          </label>
          <select id="edit-role" disabled={isMe} value={role} onChange={(e) => setRole(e.target.value as UserRole)} className="field">
            {ROLES.map(([value, words]) => (
              <option key={value} value={value}>
                {words.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-slate-600">{isMe ? 'Another admin has to change your own role.' : ROLE_WORDS[role].can}</p>
        </div>
        {stopsQuoting && <TakeOver id="role-take-over" label={`Reassign ${work} to`} person={person} everyone={everyone} value={to} onChange={setTo} />}
        <div className="flex justify-end">
          <button type="submit" disabled={busy || (name.trim() === person.name && role === person.role)} className="btn btn-primary">
            Save
          </button>
        </div>
      </form>
      {!isMe && (
        <div className="space-y-3 border-t border-slate-200 pt-4">
          {link ? (
            <LinkToPassOn link={link} name={person.name} />
          ) : (
            <div className="flex flex-wrap gap-2">
              {work && (
                <button type="button" className="btn" onClick={() => setDoing('hand-over')}>
                  Reassign their work
                </button>
              )}
              <button type="button" className="btn" disabled={busy} onClick={() => void run(() => send<PasswordLink>(`${path}/password-link`, 'POST')).then((l) => l && setLink(l))}>
                New password link
              </button>
              {person.two_step && (
                <button type="button" className="btn" onClick={() => setDoing('phone')}>
                  Reset two-factor authentication
                </button>
              )}
              <button type="button" className="btn text-red-700" onClick={() => setDoing('block')}>
                Block sign-in
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const Bounced = () => (
  <span className="mt-1 inline-block rounded bg-amber-200 px-1.5 py-0.5 text-xs">Our email to this address came back. Check the address.</span>
);

function Waiting({ people }: { people: Person[] }) {
  const { busy, run } = useChange();
  const [link, setLink] = useState<{ name: string; link: PasswordLink } | null>(null);
  const again = async (p: Person) => {
    const res = await run(() => send<{ emailed: boolean; passwordLink: PasswordLink }>(`/v1/users/${p.id}/invite`, 'POST'), (r) =>
      r.emailed ? `A new invitation is on its way to ${p.email}` : 'New link made. The old one no longer works.',
    );
    setLink(res && !res.emailed ? { name: p.name, link: res.passwordLink } : null);
  };
  return (
    <SectionCard title="Invited, not joined yet">
      <ul className="divide-y divide-slate-200">
        {people.map((p) => {
          const over = !p.invite_expires_at || new Date(p.invite_expires_at) < new Date();
          return (
            <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
              <div className="min-w-0 flex-1 basis-60">
                <div className="truncate font-semibold">{p.email}</div>
                <div className="text-slate-600">
                  {ROLE_WORDS[p.role].name}. {over ? 'The invitation has expired.' : `The invitation is valid until ${formatDateTime(p.invite_expires_at!)}.`}
                </div>
                {p.email_bounced && <Bounced />}
              </div>
              <button type="button" className={`btn ${over ? 'btn-primary' : ''}`} disabled={busy} onClick={() => void again(p)}>
                Resend invitation
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => void run(() => send(`/v1/users/${p.id}`, 'DELETE'), `The invitation to ${p.email} was revoked`)}>
                Revoke
              </button>
            </li>
          );
        })}
      </ul>
      {link && (
        <div className="mt-3 rounded-lg bg-blue-50 p-4">
          <LinkToPassOn {...link} />
        </div>
      )}
    </SectionCard>
  );
}

interface TeamSettings {
  rep_view_all: boolean;
  weekly_email: boolean;
  require_two_step: boolean;
}

function Rules() {
  const { busy, run } = useChange();
  const { session } = useAuth();
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<TeamSettings>('/v1/settings') });
  if (!settings) return null;
  const rules = [
    {
      key: 'repViewAll',
      on: settings.rep_view_all,
      title: 'Reps can see all requests',
      text: 'When this is off, a rep sees their own requests and unassigned ones.',
    },
    {
      key: 'requireTwoStep',
      on: settings.require_two_step,
      title: 'Require two-factor authentication',
      text: 'A code from an app on their phone. Whoever has none yet sets it up the next time they open Counterdesk.',
      // Otherwise the admin would be the first to be locked out.
      locked: !settings.require_two_step && !session?.user.twoStep ? 'Turn it on for yourself first, under Your account.' : undefined,
    },
    {
      key: 'weeklyEmail',
      on: settings.weekly_email,
      title: 'Weekly summary email',
      text: 'Sent to managers and admins every Monday: requests, quotes sent, quotes won, open work and open exceptions.',
    },
  ];
  return (
    <SectionCard title="Team settings">
      <div className="space-y-3">
        {rules.map((r) => (
          <label key={r.key} className="flex items-start gap-2.5">
            <input
              type="checkbox"
              checked={r.on}
              disabled={busy || Boolean(r.locked)}
              onChange={(e) => void run(() => send('/v1/settings', 'PATCH', { [r.key]: e.target.checked }), 'Saved')}
              className="mt-0.5 h-4 w-4 shrink-0"
            />
            <span>
              {r.title}
              <span className="block text-slate-600">{r.locked ?? r.text}</span>
            </span>
          </label>
        ))}
      </div>
    </SectionCard>
  );
}

/** Who works here, what they may do, and what happens to their work when they stop. */
export function TeamPage() {
  const { session } = useAuth();
  const { busy, run } = useChange();
  const [inviting, setInviting] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['users'], queryFn: () => apiFetch<{ items: Person[] }>('/v1/users') });
  const everyone = data?.items ?? [];
  const invited = everyone.filter((p) => p.status === 'invited');
  const joined = everyone.filter((p) => p.status !== 'invited').sort((a, b) => Number(a.status === 'disabled') - Number(b.status === 'disabled'));
  const person = everyone.find((p) => p.id === editing);

  return (
    <div className="min-h-full">
      <PageHeader
        title="Team"
        subtitle="Users, roles and access."
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>
            Invite people
          </button>
        }
      />
      <div className="page space-y-5">
        {!data ? (
          <Loading what="people" />
        ) : (
          <>
            {invited.length > 0 && <Waiting people={invited} />}
            <DataTable label="People">
              <thead>
                <tr>
                  <th>Name</th>
                  <th className="hidden sm:table-cell">Role</th>
                  <th className="num hidden sm:table-cell">Open requests</th>
                  <th className="num hidden sm:table-cell">Customers</th>
                  <th className="hidden md:table-cell">Two-factor authentication</th>
                  <th className="hidden lg:table-cell">Last active</th>
                  <th>
                    <span className="sr-only">Change</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {joined.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <span className="font-semibold">{p.name}</span>
                      {p.id === session?.user.id && <span className="text-slate-600"> (you)</span>}
                      <span className="block break-all text-xs text-slate-600">{p.email}</span>
                      {p.email_bounced && p.status === 'active' && <Bounced />}
                      <span className="mt-1 block text-sm sm:hidden">{p.status === 'disabled' ? <StatusBadge value="disabled" /> : ROLE_WORDS[p.role].name}</span>
                    </td>
                    <td className="hidden sm:table-cell">{p.status === 'disabled' ? <StatusBadge value="disabled" /> : ROLE_WORDS[p.role].name}</td>
                    <td className="num hidden sm:table-cell">{p.open_requests || ''}</td>
                    <td className="num hidden sm:table-cell">{p.customers || ''}</td>
                    <td className="hidden md:table-cell">{p.two_step ? 'On' : 'Off'}</td>
                    <td className="hidden text-slate-600 lg:table-cell">{p.last_active_at ? `${formatRelativeAge(p.last_active_at)} ago` : 'Never'}</td>
                    <td className="text-right">
                      {p.status === 'disabled' ? (
                        <button type="button" className="btn" disabled={busy} aria-label={`Restore access for ${p.name}`} onClick={() => void run(() => send(`/v1/users/${p.id}`, 'PATCH', { status: 'active' }), `${p.name} can sign in again`)}>
                          Restore access
                        </button>
                      ) : (
                        <button type="button" className="btn" aria-label={`Change ${p.name}`} onClick={() => setEditing(p.id)}>
                          Change
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
            <Rules />
          </>
        )}
      </div>

      <Modal open={inviting} onClose={() => setInviting(false)} title="Invite people" subtitle="Each person gets an email with a link to set a password and join.">
        {inviting && <Invite onDone={() => setInviting(false)} />}
      </Modal>
      <Modal open={Boolean(person)} onClose={() => setEditing(null)} title={person?.name ?? ''} subtitle={person?.email}>
        {person && <EditPerson key={person.id} person={person} everyone={everyone} isMe={person.id === session?.user.id} onDone={() => setEditing(null)} />}
      </Modal>
    </div>
  );
}
