import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { ColumnChoice, FileButton, LeftOut, problemText, readFile, Sample, SampleFile } from '../components/ListImport';
import { ConfirmDialog, Modal, Problem } from '../components/Modal';
import { TradeChoice, useTrade } from '../components/Trade';
import { SectionCard, useToast } from '../components/ui';
import { usualSign } from '../lib/format';

const FIELDS = [
  ['sku', 'SKU'],
  ['name', 'Name, needed for new items'],
  ['description', 'Longer description'],
  ['mpn', 'Manufacturer part number'],
  ['brand', 'Brand'],
  ['category', 'Category'],
  ['base_uom', 'Unit it is counted in'],
  ['uom_2', 'Pack unit'],
  ['factor_2', 'Pieces in a pack'],
  ['list_price', 'List price'],
  ['standard_cost', 'Cost'],
  ['qty_available', 'In stock'],
  ['upc', 'UPC'],
  ['erp_item_id', 'Item id in your ERP'],
].map(([key, label]) => ({ key: key!, label: label!, needed: key === 'sku' }));

const SAMPLE_HEAD = ['SKU', 'Name', 'Manufacturer part number', 'Unit', 'Pack unit', 'Pieces in a pack', 'List price', 'Cost', 'In stock'];
const SAMPLE_ITEMS: Record<string, string[][]> = {
  general: [
    ['GLV-NTR-L', 'Nitrile Gloves 5 Mil Powder Free Blue Large 100/Box', '', 'BX', 'CS', '10', '11.90', '7.40', '320'],
    ['LNR-55-BLK', 'Trash Liner 55 Gallon 1.5 Mil Black 100/Case', '', 'CS', '', '', '38.50', '24.10', '75'],
  ],
  fasteners: [
    ['HCS-38-150-G8', 'Hex Cap Screw 3/8-16 x 1-1/2 Grade 8 Zinc', '', 'EA', 'BX', '100', '0.41', '0.26', '4200'],
    ['FW-38-Z', 'Flat Washer 3/8 Zinc', '', 'EA', 'BX', '500', '0.04', '0.02', '12000'],
  ],
  pvf: [
    ['EL90-34-GMI', '3/4" 90 Degree Elbow Galvanized Malleable Iron Class 150 Threaded', '', 'EA', 'BX', '50', '1.72', '1.03', '640'],
    ['BV-1-THD', '1" Ball Valve Brass Full Port 600 WOG Threaded', '', 'EA', 'BX', '12', '14.50', '9.10', '85'],
  ],
  electrical: [
    ['THHN-12-STR-BK', '12 AWG THHN Stranded Copper Black 600V', '', 'FT', 'RL', '500', '0.18', '0.12', '15000'],
    ['BR-20-2P', 'Circuit Breaker 20 Amp 2 Pole 240V Plug-In', '', 'EA', '', '', '19.80', '12.40', '60'],
  ],
};

interface Import {
  importId: string;
  headers: string[];
  previewRows: string[][];
  proposedMapping: Record<string, string | null>;
}

/** Items from a file: choose it, check the columns, add them. */
export function CatalogImport({ onSaved, onDone }: { onSaved: () => void; onDone: () => void }) {
  const { trade } = useTrade();
  const { notify } = useToast();
  const [found, setFound] = useState<(Import & { chosen: Record<string, number | null> }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ said: string; problems: Array<{ row: number; message: string }>; problemCount: number } | null>(null);

  const attempt = async (work: () => Promise<void>, otherwise: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(problemText(err, otherwise));
    } finally {
      setBusy(false);
    }
  };

  const choose = (file: File) =>
    attempt(async () => {
      setFound(null);
      setSaved(null);
      const { csvText } = await apiFetch<{ csvText: string }>('/v1/lists/as-csv', {
        method: 'POST',
        body: JSON.stringify({ name: file.name, content: await readFile(file) }),
      });
      const imp = await apiFetch<Import>('/v1/catalog/imports', { method: 'POST', body: JSON.stringify({ csvText, mode: 'delta' }) });
      const at = (name: string | null | undefined) => (name ? imp.headers.indexOf(name) : -1);
      setFound({ ...imp, chosen: Object.fromEntries(FIELDS.map((f) => [f.key, at(imp.proposedMapping[f.key]) >= 0 ? at(imp.proposedMapping[f.key]) : null])) });
    }, 'The file could not be read.');

  const add = () =>
    attempt(async () => {
      const mapping = Object.fromEntries(Object.entries(found!.chosen).map(([k, i]) => [k, i === null ? null : found!.headers[i]!]));
      const res = await apiFetch<{ validRows: number; rejectedRows: number; problems: Array<{ row: number; message: string }>; problemCount: number }>(`/v1/catalog/imports/${found!.importId}/confirm-mapping`, {
        method: 'POST',
        body: JSON.stringify({ mapping }),
      });
      setFound(null);
      const said = `${res.validRows.toLocaleString()} ${res.validRows === 1 ? 'item' : 'items'} saved`;
      onSaved();
      if (res.problemCount > 0) return setSaved({ said, ...res });
      notify('success', said);
      onDone();
    }, 'The items were not added. Try again.');

  const missing = found ? FIELDS.some((f) => f.needed && found.chosen[f.key] === null) : false;
  return (
    <div className="space-y-4 text-sm">
      {!saved && <TradeChoice disabled={busy} />}
      <div className="flex flex-wrap items-center gap-3">
        <FileButton label={found ? 'Choose another file' : 'Choose a CSV or Excel file'} busy={busy} onFile={(f) => void choose(f)} />
        {!found && <SampleFile name="sample-items.csv" rows={[SAMPLE_HEAD, ...(SAMPLE_ITEMS[trade ?? 'general'] ?? [])]} />}
      </div>
      {error && (
        <p role="alert" className="font-medium text-red-700">
          {error}
        </p>
      )}
      {saved && (
        <>
          <p role="status" className="font-semibold">
            {saved.said}
          </p>
          <LeftOut title={saved.problemCount === 1 ? 'One row needs a look' : `${saved.problemCount.toLocaleString()} rows need a look`} problems={saved.problems} count={saved.problemCount} open />
          <p className="text-slate-600">Correct these rows in the file and choose it again. Items that are already saved are updated, not added twice.</p>
          <button type="button" className="btn btn-primary" onClick={onDone}>
            Done
          </button>
        </>
      )}
      {found && (
        <>
          <ColumnChoice
            fields={FIELDS}
            headers={found.headers}
            chosen={found.chosen}
            disabled={busy}
            onChoose={(key, column) => setFound({ ...found, chosen: { ...found.chosen, [key]: column } })}
          />
          <Sample headers={found.headers} rows={found.previewRows.slice(0, 5)} />
          <p className="text-slate-600">For items that are already here, only the columns chosen above change.</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="btn btn-primary" disabled={busy || missing} onClick={() => void add()}>
              {missing ? 'Choose the missing columns' : 'Add these items'}
            </button>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => setFound(null)}>
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const CHECKS: Record<string, { one: string; many: string; why: string }> = {
  same_part_number: { one: 'part number is on more than one item', many: 'part numbers are on more than one item', why: 'A buyer who gives that number has to be asked which one is meant.' },
  same_name: { one: 'name is on more than one item', many: 'names are on more than one item', why: 'Nothing tells these items apart, so a person has to choose.' },
  no_price: { one: 'item has no list price', many: 'items have no list price', why: 'They can only be quoted at a price from your ERP, a price rule or by hand.' },
  no_cost: { one: 'item has no cost', many: 'items have no cost', why: 'Their margin is not known, so a low price is not caught.' },
  nothing_read: { one: 'item has no size, grade or material in its name', many: 'items have no size, grade or material in their name', why: 'They are only found by part number or by the exact words.' },
};

/** What in the item list makes quoting harder, so it can be put right where the items are kept. */
export function CatalogCheck() {
  const { data } = useQuery({
    queryKey: ['catalog', 'check'],
    queryFn: () =>
      apiFetch<{ items: number; checks: Array<{ kind: string; count: number; examples: Array<{ text: string; skus: string[] }> }> }>('/v1/catalog/check'),
  });
  if (!data?.items) return null;
  const found = data.checks.filter((c) => c.count > 0);
  return (
    <SectionCard title="Catalog data issues" subtitle={`Checked across ${data.items.toLocaleString()} active items.`}>
      {found.length === 0 ? (
        <p className="text-sm text-slate-600">Nothing found. Every item has a price, a cost and its own part number and name.</p>
      ) : (
        <ul className="divide-y divide-slate-200">
          {found.map((c) => {
            const said = CHECKS[c.kind]!;
            return (
              <li key={c.kind}>
                <details className="py-2.5 text-sm">
                  <summary className="cursor-pointer font-medium">
                    {c.count.toLocaleString()} {c.count === 1 ? said.one : said.many}
                  </summary>
                  <p className="mt-1 text-slate-600">{said.why}</p>
                  <ul className="mt-2 space-y-1">
                    {c.examples.map((e, i) => (
                      <li key={i}>
                        <span className="font-semibold">{e.skus.join(', ')}</span> <span className="text-slate-600">{e.text}</span>
                      </li>
                    ))}
                    {c.count > c.examples.length && <li className="text-slate-600">And {(c.count - c.examples.length).toLocaleString()} more.</li>}
                  </ul>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

export interface Item {
  id: string;
  sku: string;
  mpn: string | null;
  name: string;
  description: string | null;
  base_uom: string;
  list_price: string | null;
  standard_cost: string | null;
  qty_available_cache: string | null;
  specs: Record<string, unknown>;
}

const bare = (n: string | null) => (n === null ? '' : String(Number(n)));

/** For a company that keeps its items here rather than in an ERP. */
export function EditItem({ item, onSaved, onClose }: { item: Item; onSaved: () => void; onClose: () => void }) {
  const { notify } = useToast();
  const start = {
    name: item.name,
    description: item.description ?? '',
    mpn: item.mpn ?? '',
    listPrice: bare(item.list_price),
    standardCost: bare(item.standard_cost),
    qtyAvailable: bare(item.qty_available_cache),
  };
  const [form, setForm] = useState(start);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value }) });

  const send = async (change: object, done: string) => {
    setBusy(true);
    setProblem(null);
    try {
      await apiFetch(`/v1/catalog/items/${item.id}`, { method: 'PATCH', body: JSON.stringify(change) });
      notify('success', done);
      onSaved();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The item was not saved. Check your connection and try again.');
      setLeaving(false);
      setBusy(false);
    }
  };
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    // Only what was changed: a cost that was not touched keeps its date.
    const changed = Object.fromEntries((Object.keys(form) as Array<keyof typeof form>).filter((k) => form[k] !== start[k]).map((k) => [k, k === 'name' ? form[k] : form[k].trim() || null]));
    if (Object.keys(changed).length === 0) return onClose();
    void send(changed, 'Item saved');
  };
  const amount = { inputMode: 'decimal' as const, pattern: '\\d+(\\.\\d+)?', title: 'A number, such as 12.5', className: 'field' };

  if (leaving) {
    return (
      <ConfirmDialog
        title={`Take ${item.sku} out of use?`}
        text="It is no longer found or suggested. Quotes that have it stay as they are. To use it again, import a file with its SKU."
        action="Take out of use"
        onClose={() => setLeaving(false)}
        onConfirm={() => send({ isActive: false }, `${item.sku} is out of use`)}
      />
    );
  }
  return (
    <Modal open onClose={onClose} title={item.sku} subtitle="Quotes already made keep their prices.">
      <Problem text={problem} />
      <form onSubmit={save} className="space-y-4 text-sm">
        <label className="block">
          <span className="label">Name</span>
          <input required className="field" {...field('name')} />
        </label>
        <label className="block">
          <span className="label">Longer description</span>
          <input className="field" {...field('description')} />
        </label>
        <label className="block">
          <span className="label">Manufacturer part number</span>
          <input className="field" {...field('mpn')} />
        </label>
        <div className="grid gap-4 sm:grid-cols-3">
          <label className="block">
            <span className="label">
              List price ({usualSign()} per {item.base_uom})
            </span>
            <input {...amount} {...field('listPrice')} />
          </label>
          <label className="block">
            <span className="label">
              Cost ({usualSign()} per {item.base_uom})
            </span>
            <input {...amount} {...field('standardCost')} />
          </label>
          <label className="block">
            <span className="label">In stock ({item.base_uom})</span>
            <input {...amount} {...field('qtyAvailable')} />
          </label>
        </div>
        <div className="flex flex-wrap justify-between gap-2">
          <button type="button" disabled={busy} className="btn" onClick={() => setLeaving(true)}>
            Take out of use…
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            Save item
          </button>
        </div>
      </form>
    </Modal>
  );
}
