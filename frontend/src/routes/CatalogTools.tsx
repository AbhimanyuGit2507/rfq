import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { ColumnChoice, FileButton, problemText, readFile, Sample, SampleFile } from '../components/ListImport';
import { SectionCard, useToast } from '../components/ui';

const FIELDS = [
  ['sku', 'SKU'],
  ['name', 'Name'],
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
].map(([key, label]) => ({ key: key!, label: label!, needed: key === 'sku' || key === 'name' }));

const SAMPLE_ITEMS = [
  ['SKU', 'Name', 'Manufacturer part number', 'Unit', 'Pack unit', 'Pieces in a pack', 'List price', 'Cost', 'In stock'],
  ['HCS-38-150-G8', 'Hex Cap Screw 3/8-16 x 1-1/2 Grade 8 Zinc', '', 'EA', 'BX', '100', '0.41', '0.26', '4200'],
  ['FW-38-Z', 'Flat Washer 3/8 Zinc', '', 'EA', 'BX', '500', '0.04', '0.02', '12000'],
];

interface Import {
  importId: string;
  headers: string[];
  previewRows: string[][];
  proposedMapping: Record<string, string | null>;
}

/** Items from a file: choose it, check the columns, add them. */
export function CatalogImport({ onDone }: { onDone: () => void }) {
  const { notify } = useToast();
  const [found, setFound] = useState<(Import & { chosen: Record<string, number | null> }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      const res = await apiFetch<{ validRows: number; rejectedRows: number }>(`/v1/catalog/imports/${found!.importId}/confirm-mapping`, {
        method: 'POST',
        body: JSON.stringify({ mapping }),
      });
      setFound(null);
      notify(
        res.rejectedRows ? 'info' : 'success',
        `${res.validRows.toLocaleString()} ${res.validRows === 1 ? 'item' : 'items'} saved${res.rejectedRows ? `, ${res.rejectedRows.toLocaleString()} rows left out because the SKU, the name or a price could not be read` : ''}`,
      );
      onDone();
    }, 'The items were not added. Try again.');

  const missing = found ? FIELDS.some((f) => f.needed && found.chosen[f.key] === null) : false;
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <FileButton label={found ? 'Choose another file' : 'Choose a CSV or Excel file'} busy={busy} onFile={(f) => void choose(f)} />
        {!found && <SampleFile name="sample-items.csv" rows={SAMPLE_ITEMS} />}
      </div>
      {error && (
        <p role="alert" className="font-medium text-red-700">
          {error}
        </p>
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
