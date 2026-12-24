import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { formatDateTime } from '../lib/format';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, StatusBadge, useToast } from '../components/ui';
import { Modal } from '../components/Modal';
import { useAuth } from '../lib/auth';

type Role = 'rep' | 'manager' | 'admin' | 'readonly';
interface Person {
  id: string;
  name: string;
  email: string;
  role: Role;
  status: string;
}
interface PasswordLink {
  url: string;
  expiresAt: string;
}

const ROLES: Record<Role, string> = { rep: 'Sales rep', manager: 'Manager', admin: 'Admin', readonly: 'Can only look' };

/** Who can sign in. New people choose their own password through a link the admin passes on. */
export function PeopleSettings() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { session } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('rep');
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<(PasswordLink & { name: string }) | null>(null);
  const [lostPhone, setLostPhone] = useState<Person | null>(null);
  const [password, setPassword] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const { data: people } = useQuery({
    queryKey: ['users'],
    queryFn: () => apiFetch<{ items: Person[] }>('/v1/users'),
  });
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<{ rep_view_all: boolean; weekly_email: boolean }>('/v1/settings'),
  });

  const run = async (fn: () => Promise<void>, failed: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : failed);
    } finally {
      setBusy(false);
    }
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await apiFetch<{ passwordLink: PasswordLink | null; emailed: boolean }>('/v1/users', {
        method: 'POST',
        body: JSON.stringify({ name, email, role }),
      });
      if (res.emailed) notify('success', `An invitation is on its way to ${email}`);
      else if (res.passwordLink) setLink({ ...res.passwordLink, name });
      setName('');
      setEmail('');
      void qc.invalidateQueries({ queryKey: ['users'] });
    }, 'The person was not added. Try again.');
  };

  const newLink = (p: Person) =>
    void run(async () => {
      setLink({ ...(await apiFetch<PasswordLink>(`/v1/users/${p.id}/password-link`, { method: 'POST' })), name: p.name });
    }, 'The link was not made. Try again.');

  const closeLostPhone = () => {
    setLostPhone(null);
    setPassword('');
    setRefused(null);
  };
  const resetTwoStep = (e: React.FormEvent) => {
    e.preventDefault();
    const p = lostPhone!;
    setRefused(null);
    void run(async () => {
      try {
        await apiFetch(`/v1/users/${p.id}/two-step/reset`, { method: 'POST', body: JSON.stringify({ password }) });
      } catch (err) {
        return setRefused(err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
      }
      notify('success', `${p.name} can sign in with the password alone`);
      closeLostPhone();
    }, 'The change was not saved. Try again.');
  };

  const setStatus = (p: Person, status: 'active' | 'disabled') =>
    void run(async () => {
      await apiFetch(`/v1/users/${p.id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify('success', status === 'disabled' ? `${p.name} can no longer sign in` : `${p.name} can sign in again`);
      void qc.invalidateQueries({ queryKey: ['users'] });
    }, 'The change was not saved. Try again.');

  const shareAll = (on: boolean) =>
    void run(async () => {
      await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ repViewAll: on }) });
      notify('success', on ? 'Reps can see every request' : 'Reps see their own and unassigned requests');
      void qc.invalidateQueries({ queryKey: ['settings'] });
    }, 'The setting was not saved. Try again.');

  const setWeekly = (on: boolean) =>
    void run(async () => {
      await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ weeklyEmail: on }) });
      notify('success', on ? 'Managers and admins get the Monday email' : 'The Monday email is off');
      void qc.invalidateQueries({ queryKey: ['settings'] });
    }, 'The setting was not saved. Try again.');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link!.url);
      notify('success', 'Link copied');
    } catch {
      notify('info', 'Copying is blocked here. Select the link and copy it.');
    }
  };

  return (
    <SectionCard title="People" subtitle="Each person chooses their own password through a link.">
      <form onSubmit={add} className="grid gap-3 sm:grid-cols-[1fr_1.4fr_auto_auto] sm:items-end">
        <div>
          <label className="label" htmlFor="person-name">
            Name
          </label>
          <input id="person-name" required value={name} onChange={(e) => setName(e.target.value)} className="field" />
        </div>
        <div>
          <label className="label" htmlFor="person-email">
            Work email
          </label>
          <input id="person-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="field" />
        </div>
        <div>
          <label className="label" htmlFor="person-role">
            Role
          </label>
          <select id="person-role" value={role} onChange={(e) => setRole(e.target.value as Role)} className="field">
            {Object.entries(ROLES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" disabled={busy} className="btn btn-primary py-2 text-sm">
          Add person
        </button>
      </form>

      {link && (
        <div role="status" className="mt-4 rounded-lg bg-amber-50 p-4 text-sm">
          <p className="font-semibold">Send this link to {link.name}</p>
          <p className="mt-0.5 text-slate-700">
            It works once, until {formatDateTime(link.expiresAt)}. Whoever has it can set the password, so send it to them only. It
            is not shown again.
          </p>
          <div className="mt-3 flex gap-2">
            <input
              readOnly
              aria-label={`Password link for ${link.name}`}
              value={link.url}
              onFocus={(e) => e.target.select()}
              className="field font-mono text-xs"
            />
            <button type="button" onClick={() => void copy()} className="btn">
              <Copy className="h-3.5 w-3.5" /> Copy link
            </button>
          </div>
        </div>
      )}

      <ul className="mt-4 divide-y divide-slate-200 text-sm">
        {people?.items.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5">
            <div className="min-w-0 flex-1 basis-full sm:basis-0">
              <div className="font-medium">{p.name}</div>
              <div className="truncate text-slate-600">{p.email}</div>
            </div>
            <span className="text-slate-600">{ROLES[p.role]}</span>
            <StatusBadge value={p.status} />
            {p.status === 'disabled' ? (
              <button type="button" disabled={busy} onClick={() => setStatus(p, 'active')} className="btn">
                Allow sign-in
              </button>
            ) : (
              <>
                <button type="button" disabled={busy} onClick={() => newLink(p)} className="btn">
                  New password link
                </button>
                {p.id !== session?.user.id && (
                  <>
                    <button type="button" disabled={busy} onClick={() => setLostPhone(p)} className="btn">
                      Lost phone
                    </button>
                    <button type="button" disabled={busy} onClick={() => setStatus(p, 'disabled')} className="btn">
                      Block sign-in
                    </button>
                  </>
                )}
              </>
            )}
          </li>
        ))}
      </ul>

      {settings && (
        <label className="mt-4 flex items-start gap-2.5 border-t border-slate-200 pt-4 text-sm">
          <input
            type="checkbox"
            checked={settings.rep_view_all}
            disabled={busy}
            onChange={(e) => shareAll(e.target.checked)}
            className="mt-0.5 h-4 w-4"
          />
          <span>
            Reps can see every request
            <span className="block text-slate-600">When this is off, a rep sees their own requests and those nobody has taken yet.</span>
          </span>
        </label>
      )}
      {settings && (
        <label className="mt-3 flex items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            checked={settings.weekly_email}
            disabled={busy}
            onChange={(e) => setWeekly(e.target.checked)}
            className="mt-0.5 h-4 w-4"
          />
          <span>
            Email last week’s results every Monday
            <span className="block text-slate-600">Goes to managers and admins: requests, quotes sent, quotes won and what is waiting.</span>
          </span>
        </label>
      )}

      <Modal open={lostPhone !== null} onClose={closeLostPhone} title={`Turn off sign-in codes for ${lostPhone?.name ?? ''}?`}>
        <form onSubmit={resetTwoStep} className="space-y-4 text-sm">
          <p className="text-slate-700">
            Only do this when you are sure it is them asking. They then sign in with the password alone, and get an email about it.
          </p>
          <div>
            <label className="label" htmlFor="lost-phone-password">
              Your own password
            </label>
            <input
              id="lost-phone-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="field"
            />
          </div>
          {refused && (
            <p role="alert" className="text-red-700">
              {refused}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={closeLostPhone} className="btn">
              Keep the codes
            </button>
            <button type="submit" disabled={busy} className="btn btn-primary">
              Turn off codes
            </button>
          </div>
        </form>
      </Modal>
    </SectionCard>
  );
}
