import React, { useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Tags, X } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { FileButton, problemText, readFile, SampleFile } from '../components/ListImport';
import { ConfirmDialog, Modal, Problem } from '../components/Modal';
import { DataTable, EmptyState, Listed, Loading, LoadFailed, PageHeader, SearchField, SectionCard, StatusBadge, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { formatDate } from '../lib/format';
import { useList } from '../lib/list';
import { aliasSource } from '../lib/words';

interface Term {
  id: string;
  wordings: string[];
  source: 'person' | 'file' | 'quotes';
  by: string | null;
  at: string;
  /** Wordings that stand in another entry too. */
  unclear: string[];
}
interface Suggestion {
  id: string;
  wordings: string[];
  quotes: number;
  example: { sku: string; name: string } | null;
}
export interface Knowledge {
  suggested: Suggestion[];
  own: Term[];
  shared: { entries: number; off: number };
}
interface Shared {
  total: number;
  items: Array<{ key: string; topic: string; wordings: string[]; on: boolean }>;
}
interface FileResult {
  added: number;
  already: number;
  problems: Array<{ row: number; message: string }>;
  problemCount: number;
}

const FROM = { person: 'Added', file: 'From a file', quotes: 'From your quotes' };
const MOST_WORDINGS = 20;
const count = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : more}`;

/** Everything Counterdesk knows of the words buyers use. A rep sees what stands for which item, a manager looks after all of it. */
export function WordingPage() {
  const manages = useAuth().can('aliases:manage');
  const { data: v, error, refetch } = useQuery({ queryKey: ['knowledge'], queryFn: () => apiFetch<Knowledge>('/v1/knowledge'), enabled: manages });
  return (
    <>
      <PageHeader title="Buyer wording" subtitle="Buyers rarely use the words of your item list. This is what Counterdesk knows of theirs." />
      <div className="page space-y-8">
        {manages && !v && (error ? <LoadFailed what="your terms" onRetry={() => void refetch()} /> : <Loading what="your terms" />)}
        {v && v.suggested.length > 0 && <Suggestions items={v.suggested} />}
        <ItemWording />
        {v && <OwnTerms terms={v.own} shared={v.shared} />}
      </div>
    </>
  );
}

function useSave() {
  const qc = useQueryClient();
  const { notify } = useToast();
  /** Says how it went, and shows what is there now. */
  return async (work: () => Promise<unknown>, done: string): Promise<void> => {
    try {
      await work();
      notify('success', done);
    } catch (err) {
      notify('error', problemText(err, 'The change was not saved. Try again.'));
    }
    // Also after an error: a colleague may have changed it first.
    await qc.invalidateQueries({ queryKey: ['knowledge'] });
  };
}

function Suggestions({ items }: { items: Suggestion[] }) {
  const save = useSave();
  const [busy, setBusy] = useState<string | null>(null);
  const decide = async (s: Suggestion, accept: boolean) => {
    setBusy(s.id);
    await save(() => apiFetch(`/v1/knowledge/terms/${s.id}`, { method: 'PATCH', body: JSON.stringify({ accept }) }), accept ? 'Added to your terms' : 'It will not be suggested again');
    setBusy(null);
  };
  return (
    <SectionCard title="Suggested from your approved quotes">
      <ul className="divide-y divide-slate-100">
        {items.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0">
              <p>
                Does <strong className="font-semibold">“{s.wordings[1]}”</strong> mean <strong className="font-semibold">“{s.wordings[0]}”</strong>?
              </p>
              <p className="text-sm text-slate-600">
                On {count(s.quotes, 'quote')}
                {s.example && `, for example for ${s.example.sku}, ${s.example.name}`}
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              <button type="button" className="btn btn-primary" disabled={busy !== null} aria-label={`Yes, “${s.wordings[1]}” means “${s.wordings[0]}”`} onClick={() => void decide(s, true)}>
                Yes, always
              </button>
              <button type="button" className="btn" disabled={busy !== null} aria-label={`No, “${s.wordings[1]}” does not always mean “${s.wordings[0]}”`} onClick={() => void decide(s, false)}>
                No
              </button>
            </div>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function OwnTerms({ terms, shared }: { terms: Term[]; shared: Knowledge['shared'] }) {
  const [showShared, setShowShared] = useState(false);
  const save = useSave();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Term | 'new' | null>(null);
  const [removing, setRemoving] = useState<Term | null>(null);
  const found = terms.filter((t) => t.wordings.some((w) => w.toLowerCase().includes(q.trim().toLowerCase())));
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="mr-auto">
          <h2 className="font-semibold">Words that mean the same</h2>
          <p className="text-slate-600">
            For every customer. {shared.entries.toLocaleString()} common trade terms are there already.{' '}
            <button type="button" className="link" onClick={() => setShowShared(true)}>
              See them
            </button>
          </p>
        </div>
        {terms.length > 8 && <SearchField label="Search your terms" placeholder="Wording" value={q} onChange={setQ} />}
        <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}>
          Add a term
        </button>
      </div>
      {terms.length === 0 ? (
        <EmptyState title="No terms of your own yet" description="Add the names your buyers use for your items, such as a brand, a short form or a local name. Most companies need only a few." />
      ) : found.length === 0 ? (
        <EmptyState title="No term fits" description="Try other words." />
      ) : (
        <DataTable label="Your terms">
          <thead>
            <tr>
              <th>Your name</th>
              <th>Buyers also write</th>
              <th className="hidden sm:table-cell">From</th>
              <th>
                <span className="sr-only">Change</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {found.slice(0, 200).map((t) => (
              <tr key={t.id}>
                <td className="font-semibold">{t.wordings[0]}</td>
                <td>
                  {t.wordings.slice(1).join(', ')}
                  {t.unclear.length > 0 && (
                    <span className="block text-xs font-medium text-amber-800">
                      {t.unclear.map((w) => `“${w}”`).join(' and ')} also {t.unclear.length === 1 ? 'stands' : 'stand'} for something else here, so a person is asked.
                    </span>
                  )}
                </td>
                <td className="hidden text-slate-600 sm:table-cell">
                  {FROM[t.source]}
                  <span className="block text-xs">
                    {formatDate(t.at)}
                    {t.by && `, ${t.by}`}
                  </span>
                </td>
                <td className="num whitespace-nowrap">
                  <button type="button" className="btn" aria-label={`Edit ${t.wordings[0]}`} onClick={() => setEditing(t)}>
                    Edit
                  </button>{' '}
                  <button type="button" className="btn" aria-label={`Delete ${t.wordings[0]}`} onClick={() => setRemoving(t)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
      {found.length > 200 && <p className="mt-2 text-sm text-slate-600">The first 200 of {found.length.toLocaleString()} are shown. Search to find others.</p>}
      <TermFile any={terms.length > 0} />
      {showShared && <SharedList shared={shared} onClose={() => setShowShared(false)} />}
      {editing && <TermForm term={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {removing && (
        <ConfirmDialog
          title={`Delete “${removing.wordings[0]}”?`}
          text={`Counterdesk will no longer take ${removing.wordings.slice(1).map((w) => `“${w}”`).join(', ')} for it, unless the shared list does.`}
          action="Delete term"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await save(() => apiFetch(`/v1/knowledge/terms/${removing.id}`, { method: 'DELETE' }), 'Term deleted');
            setRemoving(null);
          }}
        />
      )}
    </section>
  );
}

function TermFile({ any }: { any: boolean }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [result, setResult] = useState<FileResult | null>(null);
  const load = async (f: File) => {
    setBusy(true);
    setProblem(null);
    setResult(null);
    try {
      setResult(await apiFetch<FileResult>('/v1/knowledge/file', { method: 'POST', body: JSON.stringify({ name: f.name, content: await readFile(f) }) }));
      await qc.invalidateQueries({ queryKey: ['knowledge'] });
    } catch (err) {
      setProblem(problemText(err, 'The file was not added. Try again.'));
    }
    setBusy(false);
  };
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <FileButton label="Add from a file" busy={busy} onFile={(f) => void load(f)} />
        {any && (
          <a className="btn" href="/v1/knowledge/export">
            Download as CSV
          </a>
        )}
        <SampleFile
          name="sample-terms.csv"
          rows={[
            ['Our name', 'Also called', 'Also called'],
            ['Grease fitting', 'zerk', 'grease nipple'],
          ]}
        />
      </div>
      <Problem text={problem} />
      {result && (
        <div role="status" className="mt-3">
          <p>
            {count(result.added, 'term')} added{result.already > 0 && `, ${count(result.already, 'was', 'were')} there already`}
            {result.problemCount > 0 && `, ${count(result.problemCount, 'row')} left out:`}
          </p>
          <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto text-sm text-slate-700">
            {result.problems.map((p) => (
              <li key={p.row}>
                Row {p.row}: {p.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TermForm({ term, onClose }: { term: Term | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [name, setName] = useState(term?.wordings[0] ?? '');
  const [others, setOthers] = useState<string[]>(term ? term.wordings.slice(1) : ['']);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const wordings = [name, ...others].map((w) => w.trim()).filter(Boolean);
    setBusy(true);
    setProblem(null);
    try {
      await apiFetch(term ? `/v1/knowledge/terms/${term.id}` : '/v1/knowledge/terms', { method: term ? 'PATCH' : 'POST', body: JSON.stringify({ wordings }) });
      notify('success', term ? 'Term saved' : 'Term added');
      await qc.invalidateQueries({ queryKey: ['knowledge'] });
      onClose();
    } catch (err) {
      setProblem(problemText(err, 'The term was not saved. Try again.'));
      setBusy(false);
    }
  };
  return (
    <Modal open title={term ? 'Edit term' : 'Add a term'} onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="block">
          <span className="mb-1 block font-medium">Your name for it</span>
          <input className="field w-full" value={name} maxLength={80} required autoFocus onChange={(e) => setName(e.target.value)} placeholder="Grease fitting" />
        </label>
        <p className="mt-1 text-sm text-slate-600">The words as they stand in your item list.</p>
        <fieldset className="mt-4">
          <legend className="mb-1 font-medium">Buyers also write</legend>
          <div className="space-y-2">
            {others.map((w, i) => (
              <div key={i} className="flex gap-2">
                <input
                  className="field w-full"
                  value={w}
                  maxLength={80}
                  aria-label={`Other wording ${i + 1}`}
                  placeholder={i === 0 ? 'zerk' : ''}
                  onChange={(e) => setOthers(others.map((o, k) => (k === i ? e.target.value : o)))}
                />
                {others.length > 1 && (
                  <button type="button" className="btn btn-quiet shrink-0" aria-label={`Remove wording ${i + 1}`} onClick={() => setOthers(others.filter((_, k) => k !== i))}>
                    <X className="h-4 w-4" aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
          {others.length < MOST_WORDINGS - 1 && (
            <button type="button" className="btn btn-quiet mt-2" onClick={() => setOthers([...others, ''])}>
              Add another wording
            </button>
          )}
        </fieldset>
        <p className="mt-4 text-sm text-slate-600">Only add words that always mean the same thing. Counterdesk may fill in an item because of them.</p>
        <Problem text={problem} />
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {term ? 'Save term' : 'Add term'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function SharedList({ shared, onClose }: { shared: Knowledge['shared']; onClose: () => void }) {
  const save = useSave();
  const [q, setQ] = useState('');
  const [off, setOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data, error, refetch } = useQuery({
    queryKey: ['knowledge', 'shared', q, off],
    queryFn: () => apiFetch<Shared>(`/v1/knowledge/shared?${new URLSearchParams({ q, off: String(off) })}`),
    placeholderData: keepPreviousData,
  });
  const flip = async (entry: Shared['items'][number]) => {
    setBusy(true);
    await save(() => apiFetch('/v1/knowledge/shared', { method: 'POST', body: JSON.stringify({ key: entry.key, on: !entry.on }) }), entry.on ? 'Turned off for your company' : 'Turned on again');
    setBusy(false);
  };
  return (
    <Modal open onClose={onClose} title="Common trade terms" subtitle="Every company starts with these. They suggest an item, and you confirm it. Turn off what does not hold for your items." maxWidthClass="max-w-2xl">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SearchField label="Search the shared list" placeholder="Wording" value={q} onChange={setQ} />
        {(shared.off > 0 || off) && (
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={off} onChange={(e) => setOff(e.target.checked)} />
            Only the {shared.off.toLocaleString()} turned off
          </label>
        )}
      </div>
      {!data ? (
        error ? <LoadFailed what="list" onRetry={() => void refetch()} /> : <Loading what="list" />
      ) : data.items.length === 0 ? (
        <p className="mt-4 text-slate-600">{off && !q ? 'Nothing is turned off.' : 'No entry has these words. Add it to your terms.'}</p>
      ) : (
        <>
          <ul className="mt-3 max-h-[50vh] divide-y divide-slate-100 overflow-y-auto border-t border-slate-200" tabIndex={0} aria-label="Shared terms">
            {data.items.map((s) => (
              <li key={s.key} className="flex items-start justify-between gap-3 py-2.5 pr-1">
                <span className={`min-w-0 ${s.on ? '' : 'text-slate-500'}`}>
                  <span className="font-medium">{s.wordings[0]}</span>
                  <span className="block text-sm text-slate-600">{s.wordings.slice(1).join(', ')}</span>
                </span>
                <button type="button" className="btn shrink-0" disabled={busy} aria-label={`Turn ${s.on ? 'off' : 'on'} ${s.wordings[0]}`} onClick={() => void flip(s)}>
                  {s.on ? 'Turn off' : 'Turn on'}
                </button>
              </li>
            ))}
          </ul>
          {data.total > data.items.length && (
            <p className="mt-2 text-sm text-slate-600">
              {data.items.length} of {data.total.toLocaleString()} are shown. Search to find others.
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

interface Alias {
  id: string;
  raw_text_norm: string;
  source: string;
  confidence: string;
  confirmations: number;
  status: string;
  customerName: string | null;
  catalog_item: { sku: string; name: string };
}

/** What a buyer wrote, and the item it stood for. Saved when a quote is approved. */
function ItemWording() {
  const [q, setQ] = useState('');
  const qc = useQueryClient();
  const { notify } = useToast();
  const canManage = useAuth().can('aliases:manage');
  const list = useList<Alias>(['aliases', q], `/v1/aliases?q=${encodeURIComponent(q)}`, 25);

  const setStatus = async (id: string, status: 'active' | 'retired') => {
    try {
      await apiFetch(`/v1/aliases/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify('success', status === 'retired' ? 'Turned off. It is not used any more.' : 'Turned on');
      void qc.invalidateQueries({ queryKey: ['aliases'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
    }
  };

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="mr-auto">
          <h2 className="font-semibold">What buyers wrote, and your item</h2>
          <p className="text-slate-600">Saved for each customer when a quote is approved, and used the next time. {canManage ? 'Turn off any that are wrong.' : 'If one is wrong, tell a manager.'}</p>
        </div>
        <SearchField label="Search the wording" placeholder="Wording or item" value={q} onChange={setQ} />
      </div>
        <Listed
          list={list}
          what="wordings"
          empty={
          <EmptyState icon={Tags} title={q ? `Nothing matches “${q}”` : 'Nothing saved yet'} description={q ? undefined : 'When a quote is approved, the buyer’s descriptions and part numbers are saved for that customer.'} />
          }
        >
          {(items) => (
          <DataTable label="What buyers wrote">
              <thead>
                <tr>
                  <th>Buyer wrote</th>
                  <th>Your item</th>
                  <th className="hidden md:table-cell">From</th>
                  <th className="num hidden sm:table-cell">Times confirmed</th>
                  <th className="hidden sm:table-cell">Status</th>
                  <th>
                    <span className="sr-only">Change</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      “{a.raw_text_norm}”
                      <span className="block text-xs text-slate-600">{a.customerName ?? 'Every customer'}</span>
                    </td>
                    <td>
                      <span className="block whitespace-nowrap font-semibold">{a.catalog_item.sku}</span>
                      <span className="text-slate-600">{a.catalog_item.name}</span>
                    </td>
                    <td className="hidden text-slate-600 md:table-cell">{aliasSource(a.source)}</td>
                    <td className="num hidden sm:table-cell">{a.confirmations}</td>
                    <td className="hidden sm:table-cell">
                      <StatusBadge value={a.status} />
                    </td>
                    <td className="num">
                      {canManage && a.status !== 'active' && (
                        <button type="button" onClick={() => void setStatus(a.id, 'active')} className="btn">
                          Turn on
                        </button>
                      )}
                      {canManage && a.status !== 'retired' && (
                        <button type="button" onClick={() => void setStatus(a.id, 'retired')} className="btn ml-2">
                          Turn off
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          )}
        </Listed>
    </section>
  );
}
