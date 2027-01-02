import React, { useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { useToast } from './ui';

export interface ListCheck<R = never> {
  headers: string[];
  sample: string[][];
  fields: Array<{ key: string; label: string; needed: boolean }>;
  columns: Record<string, number | null>;
  missing: string[];
  ready: number;
  problems: Array<{ row: number; message: string }>;
  problemCount: number;
  /** What was read but could not be used, though the rows are added. */
  notes: string[];
  saved: { added: number; updated: number; removed?: number } | null;
  records?: R[];
}

const MOST_MB = 15;

/** The file as base64, or null with the reason said when it is too large to send. */
export async function readFile(file: File): Promise<string> {
  if (file.size > MOST_MB * 1_048_576) throw new Error(`This file is larger than ${MOST_MB} MB. Split it and add the parts one after the other.`);
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('The file could not be opened.'));
    r.readAsDataURL(file);
  });
  return url.slice(url.indexOf(',') + 1);
}

export const problemText = (err: unknown, otherwise: string) =>
  err instanceof ApiError ? err.message : err instanceof TypeError ? 'Could not reach the server. Nothing was saved.' : err instanceof Error ? err.message : otherwise;

export function FileButton({ label, busy, onFile }: { label: string; busy: boolean; onFile: (f: File) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    // relative: the hidden input is placed against this, not against the page.
    <span className="relative inline-block">
      <input
        ref={input}
        type="file"
        accept=".csv,.xlsx,.xls,.txt"
        className="sr-only"
        tabIndex={-1}
        aria-label={label}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) onFile(f);
        }}
      />
      <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
        <FileUp className="mr-1.5 h-4 w-4" aria-hidden />
        {busy ? 'Reading…' : label}
      </button>
    </span>
  );
}

/** What a file can look like, for whoever starts from nothing. */
export function SampleFile({ name, rows }: { name: string; rows: string[][] }) {
  const save = () => {
    const url = URL.createObjectURL(new Blob([rows.map((r) => r.map((c) => (/[",]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c)).join(',')).join('\r\n')], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <button type="button" className="link" onClick={save}>
      Download a sample file
    </button>
  );
}

const SAMPLES = {
  customers: [
    ['Customer number', 'Name', 'Email domain', 'Price level', 'Terms', 'Sales rep'],
    ['C-1001', 'Example Manufacturing', 'example.com', 'Standard', 'Net 30', 'rep@example.com'],
  ],
  prices: [
    ['Customer number', 'Item number', 'Price', 'Unit', 'Minimum quantity'],
    ['C-1001', 'HCS-38-150-G8', '0.38', 'EA', '100'],
  ],
  part_numbers: [
    ['Customer number', 'Customer part number', 'Item number'],
    ['C-1001', 'EX-4471', 'HCS-38-150-G8'],
  ],
  past_quotes: null,
};

/** Which column of the file holds each field. */
function ColumnChoice({ fields, headers, chosen, disabled, onChoose }: Chosen) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] items-end gap-3">
      {fields.map((f) => {
        const missing = f.needed && (chosen[f.key] ?? null) === null;
        return (
          <label key={f.key} className="block text-sm">
            <span className={`mb-1 block ${missing ? 'font-semibold text-red-700' : ''}`}>
              {f.label}
            </span>
            <select
              className="field w-full"
              value={chosen[f.key] ?? ''}
              disabled={disabled}
              onChange={(e) => onChoose(f.key, e.target.value === '' ? null : Number(e.target.value))}
            >
              <option value="">{f.needed ? 'Choose a column' : 'Not in this file'}</option>
              {headers.map((h, i) => (
                <option key={i} value={i}>
                  {h || `Column ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </div>
  );
}

type Chosen = { fields: Array<{ key: string; label: string; needed: boolean }>; headers: string[]; chosen: Record<string, number | null>; disabled: boolean; onChoose: (key: string, column: number | null) => void };

/** The first rows under the names they are read as. The choice of columns opens when one is missing or somebody wants it. */
export function ReadAs({ rows, ...c }: Chosen & { rows: string[][] }) {
  const missing = c.fields.filter((f) => f.needed && (c.chosen[f.key] ?? null) === null);
  const [changing, setChanging] = useState(false);
  // One column may fill two fields, such as the item number and its id in the ERP. Once is enough to see.
  const shown = c.fields
    .flatMap((f) => (c.chosen[f.key] == null ? [] : [{ label: f.label.split(',')[0]!, column: c.chosen[f.key]! }]))
    .filter((f, i, all) => all.findIndex((g) => g.column === f.column) === i);
  const unused = c.headers.filter((h, i) => h && !shown.some((s) => s.column === i));
  return (
    <div className="space-y-3">
      <p className="font-medium">{missing.length ? `Which column has the ${missing.map((f) => f.label.split(',')[0]!.toLowerCase()).join(' and the ')}?` : 'This is how your file is read:'}</p>
      {shown.length > 0 && (
        <div tabIndex={0} role="region" aria-label="First rows of the file" className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50">
              <tr className="align-top">
                {shown.map((s) => (
                  <th key={s.label} className="whitespace-nowrap px-3 py-1.5 font-semibold">
                    {s.label}
                    <span className="block font-normal text-slate-600">{c.headers[s.column] || `Column ${s.column + 1}`}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r, i) => (
                <tr key={i}>
                  {shown.map((s) => (
                    <td key={s.label} className="max-w-60 truncate px-3 py-1.5">
                      {r[s.column]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {unused.length > 0 && <p className="text-slate-600">Not used: {unused.slice(0, 8).join(', ')}{unused.length > 8 && ` and ${unused.length - 8} more`}.</p>}
      {changing || missing.length > 0 ? (
        <ColumnChoice {...c} />
      ) : (
        <button type="button" className="link" onClick={() => setChanging(true)}>
          Change the columns
        </button>
      )}
    </div>
  );
}

/** Rows of a file that could not be used, each with its reason. */
export function LeftOut({ title, problems, count, open }: { title: string; problems: Array<{ row: number; message: string }>; count: number; open?: boolean }) {
  return (
    <details className="rounded-lg bg-amber-50 px-3 py-2" open={open}>
      <summary className="cursor-pointer font-medium text-amber-800">{title}</summary>
      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
        {problems.map((p, i) => (
          <li key={i}>
            Row {p.row}: {p.message}
          </li>
        ))}
        {count > problems.length && <li>And {(count - problems.length).toLocaleString()} more.</li>}
      </ul>
    </details>
  );
}

/** Choose a file, see how its columns are read and which rows are left out, then save it. */
export function ListImport<R = never>({
  kind,
  what,
  action = 'Add',
  url = '/v1/lists',
  said: saidSaved,
  onDone,
}: {
  kind: 'customers' | 'prices' | 'part_numbers' | 'past_quotes';
  /** One and many, such as ['customer', 'customers']. */
  what: [one: string, many: string];
  action?: string;
  /** Where the file goes, for lists that are kept by something else. */
  url?: string;
  /** What to say once it is saved, when it is not simply added and updated. */
  said?: (result: ListCheck<R>) => string;
  onDone: (result: ListCheck<R>) => void;
}) {
  const { notify } = useToast();
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [check, setCheck] = useState<ListCheck<R> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const said = (n: number) => `${n.toLocaleString()} ${n === 1 ? what[0] : what[1]}`;

  const send = async (f: { name: string; content: string }, columns: Record<string, number | null> | undefined, save: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiFetch<ListCheck<R>>(url, { method: 'POST', body: JSON.stringify({ ...(url === '/v1/lists' ? { kind } : {}), ...f, columns, save }) });
      if (!save) return setCheck(res);
      setFile(null);
      setCheck(null);
      if (res.saved) notify('success', saidSaved ? saidSaved(res) : `${said(res.saved.added)} added, ${res.saved.updated.toLocaleString()} updated${res.saved.removed ? `, ${res.saved.removed.toLocaleString()} from an earlier file removed` : ''}`);
      onDone(res);
    } catch (err) {
      setError(problemText(err, 'The file could not be read.'));
    } finally {
      setBusy(false);
    }
  };

  const choose = async (f: File) => {
    setCheck(null);
    setError(null);
    try {
      const next = { name: f.name, content: await readFile(f) };
      setFile(next);
      await send(next, undefined, false);
    } catch (err) {
      setError(problemText(err, 'The file could not be opened.'));
    }
  };

  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <FileButton label={file ? 'Choose another file' : 'Choose a CSV or Excel file'} busy={busy} onFile={(f) => void choose(f)} />
        {file ? <span className="text-slate-600">{file.name}</span> : SAMPLES[kind] && <SampleFile name={`sample-${kind.replace('_', '-')}.csv`} rows={SAMPLES[kind]} />}
      </div>
      {error && (
        <p role="alert" className="font-medium text-red-700">
          {error}
        </p>
      )}
      {file && check && (
        <>
          <ReadAs
            rows={check.sample}
            fields={check.fields}
            headers={check.headers}
            chosen={check.columns}
            disabled={busy}
            onChoose={(key, column) => void send(file, { ...check.columns, [key]: column }, false)}
          />
          {check.problemCount > 0 && (
            <LeftOut title={check.problemCount === 1 ? 'One row is left out' : `${check.problemCount.toLocaleString()} rows are left out`} problems={check.problems} count={check.problemCount} />
          )}
          {check.notes.map((n) => (
            <p key={n} className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
              {n}
            </p>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || check.missing.length > 0 || check.ready === 0}
              onClick={() => void send(file, check.columns, true)}
            >
              {check.missing.length > 0 ? 'Choose the missing columns' : `${action} ${said(check.ready)}`}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              disabled={busy}
              onClick={() => {
                setFile(null);
                setCheck(null);
              }}
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}
