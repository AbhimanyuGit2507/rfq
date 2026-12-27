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

/** Which column of the file holds each field. */
export function ColumnChoice({
  fields,
  headers,
  chosen,
  disabled,
  onChoose,
}: {
  fields: Array<{ key: string; label: string; needed: boolean }>;
  headers: string[];
  chosen: Record<string, number | null>;
  disabled: boolean;
  onChoose: (key: string, column: number | null) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {fields.map((f) => {
        const missing = f.needed && (chosen[f.key] ?? null) === null;
        return (
          <label key={f.key} className="block text-sm">
            <span className={`mb-1 block ${missing ? 'font-semibold text-red-700' : ''}`}>
              {f.label}
              {f.needed ? '' : ' (optional)'}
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

export function Sample({ headers, rows }: { headers: string[]; rows: string[][] }) {
  return (
    <div tabIndex={0} role="region" aria-label="First rows of the file" className="overflow-x-auto rounded-lg border border-slate-200">
      <table className="w-full text-left text-xs">
        <thead className="bg-slate-50 text-slate-600">
          <tr>
            {headers.map((h, i) => (
              <th key={i} className="whitespace-nowrap px-3 py-1.5 font-medium">
                {h || `Column ${i + 1}`}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r, i) => (
            <tr key={i}>
              {headers.map((_, k) => (
                <td key={k} className="max-w-60 truncate px-3 py-1.5">
                  {r[k]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Choose a file, see how its columns are read and which rows are left out, then save it. */
export function ListImport<R = never>({
  kind,
  what,
  action = 'Add',
  onDone,
}: {
  kind: 'customers' | 'prices' | 'part_numbers' | 'past_quotes';
  /** One and many, such as ['customer', 'customers']. */
  what: [one: string, many: string];
  action?: string;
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
      const res = await apiFetch<ListCheck<R>>('/v1/lists', { method: 'POST', body: JSON.stringify({ kind, ...f, columns, save }) });
      if (!save) return setCheck(res);
      setFile(null);
      setCheck(null);
      if (res.saved) notify('success', `${said(res.saved.added)} added, ${res.saved.updated.toLocaleString()} updated${res.saved.removed ? `, ${res.saved.removed.toLocaleString()} from an earlier file removed` : ''}`);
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
        {file && <span className="text-slate-600">{file.name}</span>}
      </div>
      {error && (
        <p role="alert" className="font-medium text-red-700">
          {error}
        </p>
      )}
      {file && check && (
        <>
          <ColumnChoice
            fields={check.fields}
            headers={check.headers}
            chosen={check.columns}
            disabled={busy}
            onChoose={(key, column) => void send(file, { ...check.columns, [key]: column }, false)}
          />
          <Sample headers={check.headers} rows={check.sample} />
          {check.problemCount > 0 && (
            <details className="rounded-lg bg-amber-50 px-3 py-2">
              <summary className="cursor-pointer font-medium text-amber-800">
                {check.problemCount === 1 ? 'One row is left out' : `${check.problemCount.toLocaleString()} rows are left out`}
              </summary>
              <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {check.problems.map((p, i) => (
                  <li key={i}>
                    Row {p.row}: {p.message}
                  </li>
                ))}
                {check.problemCount > check.problems.length && <li>And {(check.problemCount - check.problems.length).toLocaleString()} more.</li>}
              </ul>
            </details>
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
