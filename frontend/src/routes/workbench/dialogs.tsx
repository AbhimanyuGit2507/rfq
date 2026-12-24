import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';
import { Modal } from '../../components/Modal';
import { formatUnitPrice } from '../../lib/format';
import type { QuoteLine, QuoteVersion } from './types';

interface CatalogHit {
  id: string;
  sku: string;
  name: string;
  base_uom: string;
  list_price: string | null;
  reason?: string;
}

function HitList({ items, empty, onPick }: { items: CatalogHit[] | undefined; empty: string; onPick: (i: CatalogHit) => void }) {
  if (!items) return <p className="py-6 text-sm text-slate-500">Searching…</p>;
  if (items.length === 0) return <p className="py-6 text-sm text-slate-600">{empty}</p>;
  return (
    <ul className="mt-3 max-h-96 divide-y divide-slate-200 overflow-y-auto">
      {items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            onClick={() => onPick(item)}
            className="flex w-full items-center justify-between gap-4 px-2 py-2.5 text-left hover:bg-blue-50"
          >
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{item.sku}</span>
              <span className="block truncate text-xs text-slate-600">{item.name}</span>
              {item.reason && <span className="block text-xs text-slate-500">{item.reason}</span>}
            </span>
            <span className="shrink-0 text-sm tabular-nums">
              {formatUnitPrice(item.list_price)} / {item.base_uom}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Find an item, for an existing line or for a new one. */
export function CatalogDialog({
  line,
  onPick,
  onClose,
}: {
  line: QuoteLine | null;
  onPick: (item: CatalogHit) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const { data } = useQuery({
    queryKey: ['catalog', 'search', q],
    queryFn: () => apiFetch<{ items: CatalogHit[] }>(`/v1/catalog/search?q=${encodeURIComponent(q)}`),
    placeholderData: (prev) => prev,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={line ? `Choose an item for line ${line.line_no}` : 'Add a line'}
      subtitle={line?.raw_buyer_text ? `“${line.raw_buyer_text}”` : undefined}
      maxWidthClass="max-w-xl"
    >
      <input
        autoFocus
        type="search"
        aria-label="Search the catalog"
        placeholder="SKU, part number, size or description"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        className="field"
      />
      <HitList items={data?.items} empty="Nothing found. Try fewer words, or just the size." onPick={onPick} />
    </Modal>
  );
}

export function SubstitutesDialog({ line, onPick, onClose }: { line: QuoteLine; onPick: (item: CatalogHit) => void; onClose: () => void }) {
  const { data } = useQuery({
    queryKey: ['catalog', 'subs', line.catalog_item_id],
    queryFn: () => apiFetch<{ items: CatalogHit[] }>(`/v1/catalog/items/${line.catalog_item_id}/substitutes`),
  });
  return (
    <Modal open onClose={onClose} title={`Substitutes for ${line.sku_snapshot}`} maxWidthClass="max-w-xl">
      <HitList items={data?.items} empty="Nothing else in the catalog is the same size." onPick={onPick} />
    </Modal>
  );
}

export interface HeaderPatch {
  shipTo: string | null;
  terms: string | null;
  freight?: { mode: 'flat'; value: string; label: string };
}

export function HeaderDialog({ version, onSave, onClose }: { version: QuoteVersion; onSave: (p: HeaderPatch) => void; onClose: () => void }) {
  const before = version.freight_amount ?? '0.00';
  const [shipTo, setShipTo] = useState(version.header.shipTo ?? '');
  const [terms, setTerms] = useState(version.header.terms ?? '');
  const [freight, setFreight] = useState(before);
  return (
    <Modal open onClose={onClose} title="Quote details">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            shipTo: shipTo || null,
            terms: terms || null,
            // Freight may be worked out from a rule. Saving an address must not turn it into a fixed amount.
            ...(freight !== before ? { freight: { mode: 'flat' as const, value: freight || '0.00', label: 'Freight' } } : {}),
          });
        }}
      >
        <div>
          <label className="label" htmlFor="ship-to">
            Ship to
          </label>
          <input id="ship-to" autoFocus value={shipTo} onChange={(e) => setShipTo(e.target.value)} className="field" />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label" htmlFor="terms">
              Payment terms
            </label>
            <input id="terms" value={terms} onChange={(e) => setTerms(e.target.value)} className="field" />
          </div>
          <div>
            <label className="label" htmlFor="freight">
              Freight, in dollars
            </label>
            <input
              id="freight"
              inputMode="decimal"
              pattern="\d+(\.\d{1,2})?"
              value={freight}
              onChange={(e) => setFreight(e.target.value)}
              className="field tabular-nums"
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn">
            Cancel
          </button>
          <button type="submit" className="btn btn-primary">
            Save details
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** An email written for the rep to send themselves. */
export function EmailTextDialog({
  title,
  draft,
  onCopy,
  onClose,
}: {
  title: string;
  draft: { to?: string | null; subject: string; body: string };
  onCopy: () => void;
  onClose: () => void;
}) {
  const mail = `mailto:${encodeURIComponent(draft.to ?? '')}?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(draft.body)}`;
  return (
    <Modal open onClose={onClose} title={title} subtitle="Nothing has been sent. Read it, then send it from your own email." maxWidthClass="max-w-2xl">
      {draft.to && <div className="text-sm text-slate-600">To {draft.to}</div>}
      <div className="font-semibold">{draft.subject}</div>
      <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-100 p-4 font-sans text-sm leading-relaxed">
        {draft.body}
      </pre>
      <div className="mt-4 flex justify-end gap-2">
        {/* Mail programs cut off longer links than this. */}
        {mail.length < 2_000 && (
          <a href={mail} className="btn">
            Open in your email
          </a>
        )}
        <button type="button" onClick={onCopy} className="btn btn-primary">
          Copy text
        </button>
      </div>
    </Modal>
  );
}

export function SuppliersDialog({
  lines,
  initial,
  onSend,
  onClose,
}: {
  lines: QuoteLine[];
  initial: string[];
  onSend: (lineIds: string[], vendorIds: string[]) => void;
  onClose: () => void;
}) {
  const [lineIds, setLineIds] = useState(initial);
  const [vendorIds, setVendorIds] = useState<string[]>([]);
  const { data } = useQuery({
    queryKey: ['vendors'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; name: string }> }>('/v1/vendors'),
  });
  const toggle = (set: React.Dispatch<React.SetStateAction<string[]>>, id: string) =>
    set((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const box = 'mt-1 max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 p-3 text-sm';
  return (
    <Modal open onClose={onClose} title="Ask suppliers for a price" maxWidthClass="max-w-xl">
      <fieldset>
        <legend className="label">Lines</legend>
        <div className={box}>
          {lines.map((l) => (
            <label key={l.id} className="flex items-start gap-2">
              <input type="checkbox" className="mt-1" checked={lineIds.includes(l.id)} onChange={() => toggle(setLineIds, l.id)} />
              {l.raw_buyer_text ?? l.description_snapshot}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="mt-4">
        <legend className="label">Suppliers</legend>
        <div className={box}>
          {data?.items.map((v) => (
            <label key={v.id} className="flex items-center gap-2">
              <input type="checkbox" checked={vendorIds.includes(v.id)} onChange={() => toggle(setVendorIds, v.id)} />
              {v.name}
            </label>
          ))}
          {data?.items.length === 0 && <span className="text-slate-600">No suppliers yet. Add one under Supplier quotes.</span>}
        </div>
      </fieldset>
      <div className="mt-4 flex justify-end">
        <button
          type="button"
          disabled={lineIds.length === 0 || vendorIds.length === 0}
          onClick={() => onSend(lineIds, vendorIds)}
          className="btn btn-primary"
        >
          Draft the request
        </button>
      </div>
    </Modal>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ['E', 'Next open question'],
  ['1 to 5', 'Use that suggestion'],
  ['/', 'Search the catalog for this line'],
  ['J, K', 'Next line, previous line'],
  ['Q', 'Change quantity'],
  ['P', 'Change price'],
  ['Delete', 'Remove line'],
  ['Ctrl Z', 'Undo the last quantity or price change'],
  ['Ctrl Enter', 'Approve the quote'],
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title="Keyboard shortcuts" maxWidthClass="max-w-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
        {SHORTCUTS.map(([key, what]) => (
          <React.Fragment key={key}>
            <dt className="font-semibold">{key}</dt>
            <dd>{what}</dd>
          </React.Fragment>
        ))}
      </dl>
    </Modal>
  );
}
