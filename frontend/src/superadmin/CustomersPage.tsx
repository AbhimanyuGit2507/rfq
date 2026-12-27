import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { DataTable, EmptyState, Loading, PageHeader, SearchField, Tabs } from '../components/ui';
import { formatDate, formatMoney } from '../lib/format';
import { type Overview, type Standing, type Workspace, call, dayOf, sayAttention, standingOf } from './data';
import { NewCustomer } from './NewCustomer';
import { Figure, StandingBadge } from './parts';

const TABS: Array<{ id: string; label: string; has: Standing[] | null }> = [
  { id: 'all', label: 'All', has: null },
  { id: 'pilot', label: 'Pilots', has: ['pilot'] },
  { id: 'paying', label: 'Paying', has: ['paying'] },
  { id: 'open', label: 'Ending or overdue', has: ['ending', 'overdue'] },
  { id: 'off', label: 'Ended or paused', has: ['ended', 'paused', 'deleting'] },
];
const SHOWN = 8;

export function CustomersPage() {
  const { data, error, refetch } = useQuery({ queryKey: ['operator', 'overview'], queryFn: () => call<Overview>('/overview'), refetchInterval: 60_000 });
  const [adding, setAdding] = useState(false);
  const [tab, setTab] = useState('all');
  const [search, setSearch] = useState('');
  const [allNews, setAllNews] = useState(false);

  const kinds = TABS.find((t) => t.id === tab)!.has;
  const words = search.trim().toLowerCase();
  const found = (data?.workspaces ?? []).filter((w) => (!kinds || kinds.includes(standingOf(w))) && w.name.toLowerCase().includes(words));
  const byId = new Map(data?.workspaces.map((w) => [w.id, w]));
  const news = data?.attention ?? [];

  return (
    <>
      <PageHeader
        title="Customers"
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            Add a customer
          </button>
        }
      />
      <NewCustomer open={adding} onClose={() => setAdding(false)} />
      <div className="page space-y-6">
        {error && !data && (
          <EmptyState
            title="The customers could not be loaded"
            action={
              <button type="button" className="btn" onClick={() => void refetch()}>
                Try again
              </button>
            }
          />
        )}
        {!data && !error && <Loading what="customers" />}
        {data && (
          <>
            <dl className="sheet grid divide-slate-200 max-sm:divide-y sm:grid-cols-2 lg:grid-cols-4 lg:divide-x">
              <Figure label="Revenue a month" value={formatMoney(data.totals.monthly).replace(/\.00$/, '')} hint="Agreed prices, without extra requests" />
              <Figure label="Paying customers" value={data.totals.paying.toLocaleString()} />
              <Figure label="Pilots" value={data.totals.pilots.toLocaleString()} />
              <Figure label="AI cost, last 30 days" value={formatMoney(data.totals.aiCost30Days)} />
            </dl>

            <section aria-labelledby="needs-you" className="sheet">
              <h2 id="needs-you" className="px-5 pb-2 pt-4 font-semibold">
                Needs you
              </h2>
              {news.length === 0 && data.totals.newRequests === 0 && data.unknownMail.length === 0 ? (
                <p className="px-5 pb-5 text-slate-600">Nothing right now.</p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {data.totals.newRequests > 0 && (
                    <li>
                      <Link to="/super-admin/pilot-requests" className="flex gap-x-4 px-5 py-2.5 -outline-offset-2 hover:bg-blue-50">
                        <span className="font-medium text-blue-700">
                          {data.totals.newRequests === 1 ? 'One new pilot request' : `${data.totals.newRequests} new pilot requests`}
                        </span>
                      </Link>
                    </li>
                  )}
                  {data.unknownMail.map((m) => (
                    <li key={m.address} className="flex flex-wrap gap-x-4 px-5 py-2.5">
                      <span className="w-52 shrink-0 truncate font-medium" title={m.address}>
                        {m.address}
                      </span>
                      <span className="text-slate-700">
                        {m.count === 1 ? 'One email' : `${m.count.toLocaleString()} emails`} came in for this address, which belongs to nobody. It may be mistyped in a customer’s mail rule.
                      </span>
                    </li>
                  ))}
                  {(allNews ? news : news.slice(0, SHOWN)).map((a) => (
                    <li key={`${a.workspaceId}${a.kind}`}>
                      <Link to={`/super-admin/customers/${a.workspaceId}`} className="flex flex-wrap gap-x-4 px-5 py-2.5 -outline-offset-2 hover:bg-blue-50">
                        <span className="w-52 shrink-0 truncate font-medium text-blue-700">{a.workspace}</span>
                        <span className="text-slate-700">{sayAttention(a, byId.get(a.workspaceId)?.plan === 'pilot')}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {news.length > SHOWN && !allNews && (
                <button type="button" className="link px-5 pb-4 pt-2" onClick={() => setAllNews(true)}>
                  Show all {news.length}
                </button>
              )}
            </section>

            <div className="space-y-4">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <Tabs label="Which customers" items={TABS} value={tab} onChange={setTab} />
                <SearchField label="Find a customer" placeholder="Name" value={search} onChange={setSearch} />
              </div>
              {found.length === 0 ? (
                <EmptyState title={data.workspaces.length === 0 ? 'No customers yet' : 'No customer fits'} />
              ) : (
                <CustomersTable workspaces={found} />
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function CustomersTable({ workspaces }: { workspaces: Workspace[] }) {
  return (
    <DataTable label="Customers">
      <thead>
        <tr>
          <th>Customer</th>
          <th>State</th>
          <th>Plan</th>
          <th className="num">A month</th>
          <th className="num">Requests</th>
          <th>Runs until</th>
          <th className="num">People</th>
          <th className="num">Setup</th>
          <th>Last used</th>
        </tr>
      </thead>
      <tbody>
        {workspaces.map((w) => (
          <tr key={w.id}>
            <td>
              <Link to={`/super-admin/customers/${w.id}`} className="link">
                {w.name}
              </Link>
            </td>
            <td>
              <StandingBadge w={w} />
            </td>
            <td>{w.planName}</td>
            <td className="num">{w.monthlyPrice === null ? '' : formatMoney(w.monthlyPrice)}</td>
            <td className="num">
              {w.used.toLocaleString()} of {w.included.toLocaleString()}
            </td>
            <td className="whitespace-nowrap">{w.endsAt ? dayOf(w.endsAt) : 'No end'}</td>
            <td className="num">{w.joined === w.people ? w.people : `${w.joined} of ${w.people}`}</td>
            <td className="num">
              {w.setupDone} of {w.setupTotal}
            </td>
            <td className="whitespace-nowrap">{w.lastActiveAt ? formatDate(w.lastActiveAt) : 'Never'}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
