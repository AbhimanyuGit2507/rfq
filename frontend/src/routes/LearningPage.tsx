import React, { useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { ListImport, SampleFile } from '../components/ListImport';
import { ConfirmDialog } from '../components/Modal';
import { DataTable, EmptyState, LoadFailed, Loading, Meter, More, PageHeader, SearchField, SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate } from '../lib/format';
import { AssistantTexts } from './AssistantTexts';
import { Compare } from './Compare';

interface Part {
  tested: number;
  sure: number;
  right: number;
  threshold: number | null;
}
export interface Learning {
  on: boolean;
  mayFill: boolean;
  state: 'off' | 'learning' | 'ready' | 'filling' | 'paused';
  testing: boolean;
  pausedAt: string | null;
  examples: number;
  fromPastQuotes: number;
  customers: number;
  used: number;
  test: { at: string; tested: number; firstRight: number; alone: number; aloneRight: number; repeats: Part; fresh: Part } | null;
  needed: { right: number; inARow: number };
  live: { answered: number; right: number; checks: number; checksRight: number };
  past: { allowed: number; askedAt: string | null; setup: { lines: number; once: number } };
  imports: Array<{ id: string; file: string; lines: number; at: string; by: string | null }>;
}
interface Entry {
  id: string;
  wording: string;
  sku: string;
  name: string;
  customer: string | null;
  source: string;
  at: string;
  said: string | null;
  /** Why it is kept but not used. */
  unused: 'customer' | 'reference' | null;
}

const count = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : more}`;
/** Rounded down, so that 99.9% is never shown as all of them. */
const pct = (n: number, of: number) => `${Math.floor((n / Math.max(1, of)) * 1000) / 10}%`;

/** Where it stands, in one heading and one sentence. */
export function standing(v: Learning): { title: string; text: string } {
  switch (v.state) {
    case 'off':
      return { title: 'Learning is off', text: 'Nothing new is kept and nothing it learned is used. What it learned before is still here until you delete it.' };
    case 'paused':
      return { title: 'Paused', text: `It stopped filling in lines on ${formatDate(v.pausedAt)}, because your team changed too many of its items or it no longer passed its test. Look at the corrected lines below before you let it go on.` };
    case 'filling':
      return { title: 'Filling in the lines it is sure of', text: 'A person still approves every quote. About 1 line in 10 is left to your team on purpose, to check that it is still right.' };
    case 'ready':
      return { title: 'It passed its test and can fill in lines', text: 'Until you allow it, it only suggests items and your team chooses.' };
    default:
      return v.examples === 0
        ? { title: 'Nothing learned yet', text: 'Every approved quote teaches it which of your items a buyer means. Past quotes from a file get it there sooner.' }
        : { title: 'Still learning', text: 'It suggests items and your team chooses. It has not passed its test on your own quotes yet.' };
  }
}

export function LearningPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [showLines, setShowLines] = useState(false);
  const { data: v, error, refetch } = useQuery({
    queryKey: ['learning'],
    queryFn: () => apiFetch<Learning>('/v1/learning'),
    refetchInterval: (q) => (q.state.data?.testing ? 2_000 : false),
  });
  const failed = (err: unknown) => notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
  const change = useMutation({
    mutationFn: (body: { on?: boolean; fill?: boolean }) => apiFetch<Learning>('/v1/learning', { method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: (next) => qc.setQueryData(['learning'], next),
    onError: failed,
  });

  if (!v)
    return (
      <>
        <PageHeader title="Learning" />
        <div className="page">{error ? <LoadFailed what="page" onRetry={() => void refetch()} /> : <Loading what="page" />}</div>
      </>
    );
  const { title, text } = standing(v);
  const passed = Boolean(v.test && (v.test.repeats.threshold !== null || v.test.fresh.threshold !== null));
  return (
    <>
      <PageHeader title="Learning" subtitle="Every approved quote teaches Counterdesk which item your buyers mean. Nothing to do here, unless you want to speed it up. It is used for your company only." />
      <div className="page grid items-start gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-5">
          <SectionCard>
            <h2 className="wide pt-2 text-2xl font-semibold">{title}</h2>
            <p className="mt-1 max-w-prose text-slate-700">{text}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              {(v.state === 'ready' || (v.state === 'paused' && passed)) && (
                <button type="button" className="btn btn-primary" disabled={change.isPending} onClick={() => change.mutate({ fill: true })}>
                  {v.state === 'paused' ? 'Let it go on' : 'Let it fill in lines'}
                </button>
              )}
              {(v.state === 'filling' || v.state === 'paused') && (
                <button type="button" className="btn" disabled={change.isPending} onClick={() => change.mutate({ fill: false })}>
                  Only suggest
                </button>
              )}
              <button type="button" className={v.on ? 'btn btn-quiet' : 'btn btn-primary'} disabled={change.isPending} onClick={() => change.mutate({ on: !v.on })}>
                {v.on ? 'Turn learning off' : 'Turn learning on'}
              </button>
            </div>
          </SectionCard>
          <TestCard v={v} />
          <More label="Compare it with quotes you sent">
            <Compare />
          </More>
          {v.examples > 0 && (showLines ? <Entries /> : (
            <button type="button" className="btn" onClick={() => setShowLines(true)}>
              Show the lines it learned from
            </button>
          ))}
        </div>
        <div className="min-w-0 space-y-5">
          <PastQuotes v={v} />
          <AssistantTexts />
          <YourData v={v} />
        </div>
      </div>
    </>
  );
}

function TestCard({ v }: { v: Learning }) {
  const { test: t, live } = v;
  const parts = t && [
    { name: 'Wording it has seen before', p: t.repeats },
    { name: 'New wording', p: t.fresh },
  ];
  return (
    <SectionCard title="Test on your own quotes">
      {v.testing && (
        <p role="status" className="mb-3 rounded-lg bg-blue-50 px-3 py-2 text-blue-900">
          It is testing itself on your quotes. The result will show here.
        </p>
      )}
      <p className="max-w-prose text-slate-700">
        It answers each line knowing only the quotes before it, and is compared with the item you quoted. It passes when it is right on at least {pct(v.needed.right, 1)} of the lines it is sure of. That takes{' '}
        {v.needed.inARow} or more such lines.
      </p>
      {parts && t.tested > 0 ? (
        <>
          <table className="mt-4 w-full text-left tabular-nums">
            <caption className="sr-only">Result of the test</caption>
            <thead className="text-xs text-slate-600">
              <tr className="border-b border-slate-200">
                <th className="py-2 pr-4 font-medium">Lines with</th>
                <th className="py-2 pr-4 text-right font-medium">Sure of</th>
                <th className="py-2 pr-4 text-right font-medium">Right</th>
                <th className="py-2 text-right font-medium">Result</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {parts.map(({ name, p }) => (
                <tr key={name}>
                  <th scope="row" className="py-2.5 pr-4 font-normal">
                    {name}
                  </th>
                  <td className="py-2.5 pr-4 text-right">{p.threshold === null ? '' : `${p.sure.toLocaleString()} of ${p.tested.toLocaleString()}`}</td>
                  <td className="py-2.5 pr-4 text-right">{p.threshold === null ? '' : pct(p.right, p.sure)}</td>
                  <td className={`py-2.5 text-right font-medium ${p.threshold === null ? 'text-slate-600' : 'text-emerald-700'}`}>{p.threshold === null ? 'Suggests only' : 'Passed'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-3 text-sm text-slate-600">
            Tested on {count(t.tested, 'line')} on {formatDate(t.at)}. Its first suggestion was the right item on {pct(t.firstRight, 1)} of all of them.
          </p>
        </>
      ) : (
        !v.testing && <p className="mt-3 text-slate-600">{v.examples === 0 ? 'There is nothing to test yet.' : 'The first test runs tonight.'}</p>
      )}
      {live.answered > 0 && (
        <p className="mt-3 border-t border-slate-200 pt-3">
          On the last {count(live.answered, 'approved line')} it was sure of, your team kept its item on {live.right.toLocaleString()}
          {live.checks > 0 && `. Of these, ${count(live.checks, 'was', 'were')} left to a person as a check, and ${live.checksRight.toLocaleString()} came out the same`}.
        </p>
      )}
    </SectionCard>
  );
}

function PastQuotes({ v }: { v: Learning }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const billing = useAuth().can('admin:billing');
  const [removing, setRemoving] = useState<Learning['imports'][number] | null>(null);
  const reload = () => qc.invalidateQueries({ queryKey: ['learning'] });
  const failed = (err: unknown) => notify('error', err instanceof ApiError ? err.message : 'That did not work. Try again.');
  const ask = useMutation({
    mutationFn: () => apiFetch('/v1/learning/setup', { method: 'POST' }),
    onSuccess: () => {
      notify('success', 'We have your request and will contact you');
      void reload();
    },
    onError: failed,
  });
  const { allowed, askedAt, setup } = v.past;
  return (
    <SectionCard title="Past quotes">
      <p className="mb-4 text-slate-700">Load a file of old quotes that has what the buyer wrote and the item you quoted. Add the date and the customer if you have them.</p>
      {v.on ? (
        <>
          <ListImport kind="past_quotes" url="/v1/learning/imports" what={['line', 'lines']} action="Learn from" said={(r) => `${count(r.saved!.added, 'line')} added. It now tests itself on them.`} onDone={() => void reload()} />
          <p className="mt-2 text-sm">
            <SampleFile
              name="sample-past-quotes.csv"
              rows={[
                ['Quote number', 'Quote date', 'Customer number', 'Buyer wrote', 'Quantity', 'Item number'],
                ['Q-1001', '2026-03-14', 'C-1001', '3/8 x 1-1/2 hex bolt gr 8 zinc', '100', 'HCS-38-150-G8'],
              ]}
            />
          </p>
        </>
      ) : (
        <p className="text-slate-600">Turn learning on to load a file.</p>
      )}
      <p className="mb-2 mt-5">
        <strong className="font-semibold tabular-nums">{v.fromPastQuotes.toLocaleString()}</strong> of {allowed.toLocaleString()} lines loaded
      </p>
      <Meter label="Lines of past quotes loaded" value={(v.fromPastQuotes / Math.max(1, allowed)) * 100} />
      {v.imports.length > 0 && (
        <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-200">
          {v.imports.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-3 py-2.5">
              <span className="min-w-0">
                <span className="block truncate font-medium">{i.file}</span>
                <span className="text-sm text-slate-600">
                  {count(i.lines, 'line')}, {formatDate(i.at)}
                  {i.by && `, ${i.by}`}
                </span>
              </span>
              <button type="button" className="btn shrink-0" aria-label={`Remove ${i.file}`} onClick={() => setRemoving(i)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {allowed < setup.lines && (
        <div className="mt-5 border-t border-slate-200 pt-4">
          <h3 className="font-semibold">Have us set it up</h3>
          <p className="mt-1 text-slate-700">
            We put your old quotes in order, load up to {setup.lines.toLocaleString()} lines and go through the test result with you. ${setup.once.toLocaleString()} once, on an invoice.
          </p>
          {askedAt ? (
            <p className="mt-2 font-medium">You asked for it on {formatDate(askedAt)}. We will contact you.</p>
          ) : billing ? (
            <button type="button" className="btn mt-3" disabled={ask.isPending} onClick={() => ask.mutate()}>
              Ask for the setup
            </button>
          ) : (
            <p className="mt-2 text-slate-600">An admin can ask for it here.</p>
          )}
        </div>
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.file}?`}
          text="Everything this file taught is deleted, and the test runs again without it."
          action="Remove file"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await apiFetch(`/v1/learning/imports/${removing.id}`, { method: 'DELETE' });
              notify('success', 'File removed');
              await reload();
            } catch (err) {
              failed(err);
            }
          }}
        />
      )}
    </SectionCard>
  );
}

function YourData({ v }: { v: Learning }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const canExport = useAuth().can('admin:export');
  const [asking, setAsking] = useState(false);
  return (
    <SectionCard title="Your data">
      <p className="text-slate-700">
        It learned from {count(v.examples, 'line')}
        {v.examples > v.used && `, and uses the newest ${v.used.toLocaleString()}`}. No other company sees or uses them. To stop it for one customer, open that customer.
      </p>
      {v.examples > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
          {canExport && (
            <a className="btn" href="/v1/learning/export">
              Download as CSV
            </a>
          )}
          <button type="button" className="btn btn-quiet text-red-700" onClick={() => setAsking(true)}>
            Delete all of it
          </button>
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title={`Delete ${count(v.examples, 'line')}?`}
          text="Everything it learned is deleted, loaded files included, and cannot be brought back. Your quotes, customers and buyer wording stay."
          action="Delete all of it"
          onClose={() => setAsking(false)}
          onConfirm={async () => {
            try {
              await apiFetch('/v1/learning', { method: 'DELETE' });
              notify('success', 'Everything it learned is deleted');
              await qc.invalidateQueries({ queryKey: ['learning'] });
            } catch (err) {
              notify('error', err instanceof ApiError ? err.message : 'Nothing was deleted. Try again.');
            }
          }}
        />
      )}
    </SectionCard>
  );
}

function Entries() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [q, setQ] = useState('');
  const [wrong, setWrong] = useState(false);
  const { data, error, refetch } = useQuery({
    queryKey: ['learning', 'entries', q, wrong],
    queryFn: () => apiFetch<{ items: Entry[] }>(`/v1/learning/entries?${new URLSearchParams({ q, wrong: String(wrong) })}`),
    placeholderData: keepPreviousData,
  });
  const remove = async (id: string) => {
    try {
      await apiFetch(`/v1/learning/entries/${id}`, { method: 'DELETE' });
      notify('success', 'Line deleted');
      await qc.invalidateQueries({ queryKey: ['learning'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The line was not deleted. Try again.');
    }
  };
  if (data?.items.length === 0 && !q && !wrong) return null;
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2">
        <h2 className="mr-auto font-semibold">Lines it learned from</h2>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={wrong} onChange={(e) => setWrong(e.target.checked)} />
          Only corrected
        </label>
        <SearchField label="Search the lines" placeholder="Wording, item or customer" value={q} onChange={setQ} />
      </div>
      {!data ? (
        error ? <LoadFailed what="lines" onRetry={() => void refetch()} /> : <Loading what="lines" />
      ) : data.items.length === 0 ? (
        <EmptyState title={wrong && !q ? 'No corrected lines' : 'No line fits'} description={wrong && !q ? 'Lines where it was sure of one item and your team chose another show here.' : 'Try other words.'} />
      ) : (
        <>
          <DataTable label="Lines it learned from">
            <thead>
              <tr>
                <th>Buyer wrote</th>
                <th>Your item</th>
                <th className="hidden sm:table-cell">From</th>
                <th>
                  <span className="sr-only">Delete</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((e) => (
                <tr key={e.id}>
                  <td>
                    “{e.wording}”
                    <span className="block text-xs text-slate-600">
                      {e.customer ?? 'All customers'}
                      {e.unused === 'customer' && ', not used: learning is off for this customer'}
                      {e.unused === 'reference' && ', not used: that wording is turned off'}
                    </span>
                  </td>
                  <td>
                    <span className="block whitespace-nowrap font-semibold">{e.sku}</span>
                    <span className="text-slate-600">{e.name}</span>
                    {e.said && <span className="block text-xs font-medium text-amber-800">It had said {e.said}</span>}
                  </td>
                  <td className="hidden text-slate-600 sm:table-cell">
                    {e.source === 'APPROVED' ? 'Approved quote' : 'Past quote'}
                    <span className="block text-xs">{formatDate(e.at)}</span>
                  </td>
                  <td className="num">
                    <button type="button" className="btn" aria-label={`Delete “${e.wording}”`} onClick={() => void remove(e.id)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
          {data.items.length === 100 && <p className="mt-2 text-sm text-slate-600">The latest 100 are shown. Search to find others.</p>}
        </>
      )}
    </section>
  );
}
