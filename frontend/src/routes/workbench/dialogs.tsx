import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';
import { Modal, Problem } from '../../components/Modal';
import { formatQty, formatUnitPrice, usualSign } from '../../lib/format';
import { typedNumber } from '../../lib/typed-number';
import type { QuoteLine, QuoteVersion } from './types';

interface CatalogHit {
  id: string;
  sku: string;
  name: string;
  base_uom: string;
  list_price: string | null;
  qty_available_cache?: string | null;
  reason?: string;
}

function HitList({ items, failed, empty, onPick }: { items: CatalogHit[] | undefined; failed: boolean; empty: string; onPick: (i: CatalogHit) => void }) {
  if (!items && failed) return <p role="alert" className="py-6 text-sm text-red-700">The catalog could not be searched. Check your connection, then type again.</p>;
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
            <span className="shrink-0 text-right text-sm tabular-nums">
              <span className="block">
                {formatUnitPrice(item.list_price)} / {item.base_uom}
              </span>
              {item.qty_available_cache != null && (
                <span className={`block text-xs ${Number(item.qty_available_cache) > 0 ? 'text-slate-600' : 'text-amber-700'}`}>
                  {Number(item.qty_available_cache) > 0 ? `${formatQty(item.qty_available_cache)} in stock` : 'Out of stock'}
                </span>
              )}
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
  title = line ? `Choose an item for line ${line.line_no}` : 'Add a line',
  start = line?.raw_buyer_text ?? '',
  onPick,
  onOutside,
  onClose,
}: {
  line: QuoteLine | null;
  title?: string;
  /** What to search for first: usually what the buyer wrote. */
  start?: string;
  onPick: (item: CatalogHit) => void;
  /** For something that is not in the catalog. */
  onOutside?: () => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState(start.slice(0, 200));
  const { data, isError } = useQuery({
    queryKey: ['catalog', 'search', q],
    queryFn: () => apiFetch<{ items: CatalogHit[] }>(`/v1/catalog/search?q=${encodeURIComponent(q)}`),
    placeholderData: (prev) => prev,
  });
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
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
        // Typing replaces what the search began with.
        onFocus={(e) => e.target.select()}
        className="field"
      />
      <HitList items={data?.items} empty="Nothing found. Try fewer words, or just the size." failed={isError} onPick={onPick} />
      {onOutside && (
        <button type="button" className="link mt-3" onClick={onOutside}>
          Add an item that is not in the catalog
        </button>
      )}
    </Modal>
  );
}

export function SubstitutesDialog({ line, onPick, onClose }: { line: QuoteLine; onPick: (item: CatalogHit) => void; onClose: () => void }) {
  const { data, isError } = useQuery({
    queryKey: ['catalog', 'subs', line.catalog_item_id],
    queryFn: () => apiFetch<{ items: CatalogHit[] }>(`/v1/catalog/items/${line.catalog_item_id}/substitutes`),
  });
  return (
    <Modal open onClose={onClose} title={`Substitutes for ${line.sku_snapshot}`} maxWidthClass="max-w-xl">
      <HitList items={data?.items} empty="Nothing else in the catalog is the same size." failed={isError} onPick={onPick} />
    </Modal>
  );
}

export interface HeaderPatch {
  shipTo: string | null;
  terms: string | null;
  notes: string | null;
  requestedDate?: string | null;
  validUntil?: string;
  freight?: { mode: 'flat'; value: string; label: string };
}

function Buttons({ save, busy, onClose }: { save: string; busy: boolean; onClose: () => void }) {
  return (
    <div className="flex justify-end gap-2">
      <button type="button" onClick={onClose} className="btn">
        Cancel
      </button>
      <button type="submit" disabled={busy} className="btn btn-primary">
        {busy ? 'Saving…' : save}
      </button>
    </div>
  );
}

const today = () => new Date().toISOString().slice(0, 10);

export function HeaderDialog({ version, problem, busy, onSave, onClose }: { version: QuoteVersion; problem: string | null; busy: boolean; onSave: (p: HeaderPatch) => void; onClose: () => void }) {
  const { header } = version;
  const [before] = useState({ freight: version.freight_amount ?? '0.00', validUntil: header.validUntil ?? '' });
  const [shipTo, setShipTo] = useState(header.shipTo ?? '');
  const [terms, setTerms] = useState(header.terms ?? '');
  const [notes, setNotes] = useState(header.notes ?? '');
  const [neededBy, setNeededBy] = useState(header.requestedDate ?? '');
  const [validUntil, setValidUntil] = useState(before.validUntil);
  const [freight, setFreight] = useState(before.freight);
  return (
    <Modal open onClose={onClose} title="Quote details">
      <Problem text={problem} />
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({
            shipTo: shipTo || null,
            terms: terms || null,
            notes: notes.trim() || null,
            ...(neededBy !== (header.requestedDate ?? '') ? { requestedDate: neededBy || null } : {}),
            ...(validUntil && validUntil !== before.validUntil ? { validUntil } : {}),
            // Freight may be worked out from a rule. Saving an address must not turn it into a fixed amount.
            ...(freight !== before.freight ? { freight: { mode: 'flat' as const, value: freight || '0.00', label: 'Freight' } } : {}),
          });
        }}
      >
        <div>
          <label className="label" htmlFor="ship-to">
            Ship to
          </label>
          <input id="ship-to" autoFocus value={shipTo} onChange={(e) => setShipTo(e.target.value)} className="field" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="needed-by">
              Needed by
            </label>
            <input id="needed-by" type="date" value={neededBy.slice(0, 10)} onChange={(e) => setNeededBy(e.target.value)} className="field" />
          </div>
          <div>
            <label className="label" htmlFor="valid-until">
              Valid until
            </label>
            <input
              id="valid-until"
              type="date"
              min={validUntil === before.validUntil ? undefined : today()}
              value={validUntil}
              onChange={(e) => setValidUntil(e.target.value)}
              className="field"
            />
          </div>
          <div>
            <label className="label" htmlFor="terms">
              Payment terms
            </label>
            <input id="terms" value={terms} onChange={(e) => setTerms(e.target.value)} className="field" />
          </div>
          <div>
            <label className="label" htmlFor="freight">
              Freight ({usualSign()})
            </label>
            <input
              id="freight"
              inputMode="decimal"
              pattern="\d+(\.\d{1,2})?"
              title="A number, such as 45 or 45.50"
              value={freight}
              onChange={(e) => setFreight(e.target.value)}
              className="field tabular-nums"
            />
          </div>
        </div>
        <div>
          <label className="label" htmlFor="notes">
            Notes for the buyer (printed on the quote)
          </label>
          <textarea id="notes" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} className="field" />
        </div>
        <Buttons save="Save details" busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

export interface OwnPrice {
  qty: string;
  uom: string;
  unitPrice: string;
}

/** A price the rep sets, for a line that is there already or for one that is not in the catalog. */
export function OwnPriceDialog({
  line,
  problem,
  busy,
  onSave,
  onClose,
}: {
  line: QuoteLine | null;
  problem: string | null;
  busy: boolean;
  onSave: (p: OwnPrice & { text: string }) => void;
  onClose: () => void;
}) {
  // Something from the catalog has its name there.
  const named = !line?.catalog_item_id;
  const [text, setText] = useState(named ? (line?.description_snapshot ?? line?.raw_buyer_text ?? '') : '');
  const [qty, setQty] = useState(String(Number(line?.requested_qty ?? line?.qty ?? 1)));
  const [uom, setUom] = useState((line?.requested_uom ?? line?.uom ?? 'EA').toUpperCase());
  const [unitPrice, setUnitPrice] = useState(named && Number(line?.unit_price) > 0 ? String(Number(line!.unit_price)) : '');
  return (
    <Modal
      open
      onClose={onClose}
      title={!line ? 'Add an item that is not in the catalog' : line.catalog_item_id ? `Price for line ${line.line_no}` : `Quote line ${line.line_no} without a catalog item`}
      subtitle={line ? `“${line.raw_buyer_text ?? line.description_snapshot}”` : undefined}
    >
      <Problem text={problem} />
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ text: text.trim(), qty: typedNumber(qty) ?? qty, uom: uom.trim(), unitPrice: typedNumber(unitPrice) ?? unitPrice });
        }}
      >
        {named && (
          <label className="block">
            <span className="label">Description on the quote</span>
            <input autoFocus={!line} required maxLength={500} value={text} onChange={(e) => setText(e.target.value)} className="field" />
          </label>
        )}
        <div className="grid grid-cols-3 gap-4">
          <label>
            <span className="label">Quantity</span>
            <input required inputMode="decimal" pattern="[\d,]*\.?\d+" title="A number" value={qty} onChange={(e) => setQty(e.target.value)} className="field tabular-nums" />
          </label>
          <label>
            <span className="label">Unit</span>
            <input required value={uom} onChange={(e) => setUom(e.target.value)} className="field" />
          </label>
          <label>
            <span className="label">Unit price ({usualSign()})</span>
            <input
              required
              autoFocus={Boolean(line)}
              inputMode="decimal"
              pattern="[\d,]*\.?\d+"
              title="A number, such as 1.25"
              value={unitPrice}
              onChange={(e) => setUnitPrice(e.target.value)}
              className="field tabular-nums"
            />
          </label>
        </div>
        {!line?.catalog_item_id && <p className="text-sm text-slate-600">Without a catalog item the cost is not known, so no margin is shown for this line.</p>}
        <Buttons save={line ? 'Use this price' : 'Add the line'} busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

const WHY_CLOSED = [
  ['not_a_request', 'It is not a quote request'],
  ['no_quote', 'We will not quote it'],
  ['answered', 'It was answered another way'],
] as const;

/** Puts away a request that gets no quote. */
export function CloseRequestDialog({ problem, busy, onSave, onClose }: { problem: string | null; busy: boolean; onSave: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState<string>(WHY_CLOSED[0][0]);
  return (
    <Modal open onClose={onClose} title="Close this request?" subtitle="The buyer is not told. You can open it again under Requests, Closed." maxWidthClass="max-w-md">
      <Problem text={problem} />
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(reason);
        }}
      >
        <fieldset className="space-y-2 text-sm">
          <legend className="label">Why</legend>
          {WHY_CLOSED.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2">
              <input type="radio" name="why" checked={reason === id} onChange={() => setReason(id)} />
              {label}
            </label>
          ))}
        </fieldset>
        <Buttons save="Close request" busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

/** What the buyer should know about one line. Both are printed on the quote. */
export function LineNoteDialog({
  line,
  problem,
  busy,
  onSave,
  onClose,
}: {
  line: QuoteLine;
  problem: string | null;
  busy: boolean;
  onSave: (p: { note: string | null; leadTimeDays: number | null }) => void;
  onClose: () => void;
}) {
  const [note, setNote] = useState(line.note ?? '');
  const [days, setDays] = useState(line.lead_time_days ? String(line.lead_time_days) : '');
  return (
    <Modal open onClose={onClose} title={`Line ${line.line_no}: ${line.sku_snapshot ?? line.description_snapshot ?? ''}`} subtitle="The buyer sees both on the quote.">
      <Problem text={problem} />
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ note: note.trim() || null, leadTimeDays: days ? Number(days) : null });
        }}
      >
        <label className="block">
          <span className="label">Lead time in days</span>
          <input autoFocus type="number" min={0} max={3650} step={1} value={days} onChange={(e) => setDays(e.target.value)} className="field max-w-32" />
        </label>
        <label className="block">
          <span className="label">Note</span>
          <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} className="field" />
        </label>
        <Buttons save="Save" busy={busy} onClose={onClose} />
      </form>
    </Modal>
  );
}

/** An email written for the rep to send themselves. */
export function EmailTextDialog({
  title,
  draft,
  onCopy,
  onSent,
  onClose,
}: {
  title: string;
  draft: { to?: string | null; subject: string; body: string };
  onCopy: () => void;
  /** Given when it matters whether it went out. Only the person who sent it knows. */
  onSent?: () => void;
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
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        {/* Mail programs cut off longer links than this. */}
        {mail.length < 2_000 && (
          <a href={mail} className="btn">
            Open in your email
          </a>
        )}
        <button type="button" onClick={onCopy} className={`btn ${onSent ? '' : 'btn-primary'}`}>
          Copy text
        </button>
        {onSent && (
          <button type="button" onClick={onSent} className="btn btn-primary">
            I have sent it
          </button>
        )}
      </div>
    </Modal>
  );
}

export function SuppliersDialog({
  lines,
  initial,
  problem,
  busy,
  onSend,
  onClose,
}: {
  lines: QuoteLine[];
  initial: string[];
  problem: string | null;
  busy: boolean;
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
    <Modal open onClose={onClose} title="Request supplier pricing" maxWidthClass="max-w-xl">
      <Problem text={problem} />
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
          disabled={busy || lineIds.length === 0 || vendorIds.length === 0}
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
  ['C', 'Choose the customer'],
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
