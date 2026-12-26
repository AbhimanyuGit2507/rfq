import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { DataTable, EmptyState, Loading, PageHeader } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { type Event, type PilotRequest, type SystemState, call, eventDetail, eventName } from './data';
import { NewCustomer } from './NewCustomer';
import { useAct } from './parts';

function Failed({ what, retry }: { what: string; retry: () => unknown }) {
  return (
    <EmptyState
      title={`${what} could not be loaded`}
      action={
        <button type="button" className="btn" onClick={() => void retry()}>
          Try again
        </button>
      }
    />
  );
}

const STATUS: Record<PilotRequest['status'], string> = { new: 'New', talking: 'We are talking', customer: 'Customer', closed: 'Closed' };

export function PilotRequestsPage() {
  const { data, error, refetch } = useQuery({ queryKey: ['operator', 'pilot-requests'], queryFn: () => call<{ items: PilotRequest[] }>('/pilot-requests'), refetchInterval: 60_000 });
  const [opening, setOpening] = useState<PilotRequest | null>(null);
  const items = data?.items ?? [];
  const open = items.filter((p) => p.status === 'new' || p.status === 'talking');
  const rest = items.filter((p) => !open.includes(p));
  return (
    <>
      <PageHeader title="Pilot requests" subtitle="From the form on the website. They are deleted by themselves after a year." />
      <NewCustomer key={opening?.id} open={opening !== null} from={opening ?? undefined} onClose={() => setOpening(null)} />
      <div className="page space-y-6">
        {error && !data && <Failed what="The requests" retry={refetch} />}
        {!data && !error && <Loading what="requests" />}
        {data && open.length === 0 && <EmptyState title="Nobody is waiting for an answer" />}
        {open.length > 0 && <Requests items={open} onOpen={setOpening} />}
        {rest.length > 0 && (
          <div>
            <h2 className="mb-2 font-semibold">Answered</h2>
            <Requests items={rest} onOpen={setOpening} />
          </div>
        )}
      </div>
    </>
  );
}

function Requests({ items, onOpen }: { items: PilotRequest[]; onOpen: (p: PilotRequest) => void }) {
  return (
    <ul className="sheet divide-y divide-slate-200">
      {items.map((p) => (
        <Request key={p.id} p={p} onOpen={() => onOpen(p)} />
      ))}
    </ul>
  );
}

function Request({ p, onOpen }: { p: PilotRequest; onOpen: () => void }) {
  const [sure, setSure] = useState(false);
  const setStatus = useAct((status: string) => call(`/pilot-requests/${p.id}`, 'PATCH', { status }), 'Saved');
  const remove = useAct(() => call(`/pilot-requests/${p.id}`, 'DELETE'), 'Deleted');
  return (
    <li className="flex flex-wrap gap-x-8 gap-y-3 px-5 py-4">
      <div className="min-w-60 flex-1">
        <p className="font-semibold">{p.company}</p>
        <p>
          {p.name},{' '}
          <a className="link" href={`mailto:${encodeURIComponent(p.email)}`}>
            {p.email}
          </a>
        </p>
        <p className="text-slate-600">
          {formatDateTime(p.createdAt)}
          {p.erp ? `. ERP: ${p.erp}` : ''}
        </p>
        {p.note && <p className="mt-2 max-w-prose whitespace-pre-wrap">{p.note}</p>}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {p.workspaceId ? (
          <Link to={`/super-admin/customers/${p.workspaceId}`} className="btn">
            Open customer
          </Link>
        ) : (
          <button type="button" className="btn btn-primary" onClick={onOpen}>
            Open a workspace
          </button>
        )}
        <select aria-label={`State of the request from ${p.company}`} className="field w-auto py-1.5" value={p.status} disabled={setStatus.isPending} onChange={(e) => setStatus.mutate(e.target.value)}>
          {Object.entries(STATUS).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <button type="button" className={`btn ${sure ? 'text-red-700' : ''}`} disabled={remove.isPending} onBlur={() => setSure(false)} onClick={() => (sure ? remove.mutate() : setSure(true))}>
          {sure ? 'Delete for good?' : 'Delete'}
        </button>
      </div>
    </li>
  );
}

/** What each queue does, in the order a request goes through them. */
const QUEUES: Record<string, string> = {
  intake: 'Taking in mail',
  understand: 'Reading',
  customers: 'Finding the customer',
  match: 'Finding items',
  price: 'Pricing',
  rules: 'Checking rules',
  notify: 'Telling people',
  orders: 'Orders',
  'erp-sync': 'ERP',
  export: 'Exports',
  maintenance: 'Hourly jobs',
};

export function SystemPage() {
  const { data, error, refetch } = useQuery({ queryKey: ['operator', 'system'], queryFn: () => call<SystemState>('/system'), refetchInterval: 15_000 });
  const parts: Array<[string, boolean, string, string]> = data
    ? [
        ['Database', data.database, 'Works', 'Does not answer'],
        ['Worker', data.worker, 'Works', 'Has stopped. New mail is kept and not read until it runs again.'],
        ['Queue', data.redis, 'Works', 'Does not answer'],
        ['File storage', data.storage, 'Works', 'Does not answer'],
        ['Document reader', data.reader, 'Works', 'Does not answer. Requests wait.'],
        ['Email from Counterdesk', data.mail, 'Set up', 'Not set up. Invitations are shown as links.'],
      ]
    : [];
  return (
    <>
      <PageHeader title="System" />
      <div className="page space-y-6">
        {error && !data && <Failed what="The system" retry={refetch} />}
        {!data && !error && <Loading what="system" />}
        {data && (
          <>
            <dl className="sheet divide-y divide-slate-100">
              {parts.map(([name, ok, good, bad]) => (
                <div key={name} className="flex flex-wrap gap-x-6 px-5 py-2.5">
                  <dt className="w-52 font-medium">{name}</dt>
                  <dd className={ok ? 'text-emerald-700' : 'font-medium text-red-700'}>{ok ? good : bad}</dd>
                </div>
              ))}
              <div className="flex flex-wrap gap-x-6 px-5 py-2.5">
                <dt className="w-52 font-medium">Card payments</dt>
                <dd>{data.payments ? 'Come in from Stripe' : 'Not used. Mark payments by hand.'}</dd>
              </div>
              <div className="flex flex-wrap gap-x-6 px-5 py-2.5">
                <dt className="w-52 font-medium">AI, last 24 hours</dt>
                <dd className={data.ai.failed > data.ai.calls / 10 ? 'font-medium text-red-700' : ''}>
                  {data.ai.calls.toLocaleString()} calls, {data.ai.failed.toLocaleString()} failed ({data.ai.provider})
                </dd>
              </div>
            </dl>
            <div>
              <h2 className="mb-2 font-semibold">Work of all customers</h2>
              <DataTable label="Work of all customers">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th className="num">Waiting</th>
                    <th className="num">Running</th>
                    <th className="num">Later</th>
                    <th className="num">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.queues.map((q) => (
                    <tr key={q.name}>
                      <td>{QUEUES[q.name] ?? q.name}</td>
                      <td className="num">{q.waiting.toLocaleString()}</td>
                      <td className="num">{q.active.toLocaleString()}</td>
                      <td className="num">{q.delayed.toLocaleString()}</td>
                      <td className={`num ${q.failed ? 'font-semibold text-red-700' : ''}`}>{q.failed.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </div>
          </>
        )}
      </div>
    </>
  );
}

export function LogPage() {
  const { data, error, refetch } = useQuery({ queryKey: ['operator', 'log'], queryFn: () => call<{ items: Event[] }>('/log') });
  return (
    <>
      <PageHeader title="Log" subtitle="What was done in this panel, newest first. Entries cannot be changed or removed here." />
      <div className="page">
        {error && !data && <Failed what="The log" retry={refetch} />}
        {!data && !error && <Loading what="log" />}
        {data && data.items.length === 0 && <EmptyState title="Nothing yet" />}
        {data && data.items.length > 0 && (
          <DataTable label="Log">
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>What</th>
                <th>Customer</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((e) => (
                <tr key={e.id}>
                  <td className="whitespace-nowrap">{formatDateTime(e.at)}</td>
                  <td>{e.by ?? 'Somebody'}</td>
                  <td>{[eventName(e.action), eventDetail(e)].filter(Boolean).join(', ')}</td>
                  <td>
                    {e.workspaceId && e.workspace ? (
                      <Link className="link" to={`/super-admin/customers/${e.workspaceId}`}>
                        {e.workspace}
                      </Link>
                    ) : e.workspaceId ? (
                      'Deleted customer'
                    ) : (
                      ''
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </div>
    </>
  );
}
