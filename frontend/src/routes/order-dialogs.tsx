import React, { useState } from 'react';
import { Modal, Problem } from '../components/Modal';
import { typedNumber } from '../lib/typed-number';
import type { OrderLine } from './OrderReviewPage';
import { CatalogDialog } from './workbench/dialogs';

interface LineChange {
  qty?: string;
  uom?: string;
  catalogItemId?: string;
}

/** Puts right what was read from the order. Answers about the line are asked for again. */
export function ChangeLineDialog({ line, busy, problem, onSave, onClose }: { line: OrderLine; busy: boolean; problem: string | null; onSave: (c: LineChange) => void; onClose: () => void }) {
  const [qty, setQty] = useState(line.qty ? String(Number(line.qty)) : '');
  const [uom, setUom] = useState(line.uom ?? '');
  const [item, setItem] = useState<{ id: string; sku: string; name: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const [bad, setBad] = useState<string | null>(null);

  if (searching) {
    return (
      <CatalogDialog
        line={null}
        title={`Item of line ${line.line_no}`}
        start={line.raw_text}
        onClose={() => setSearching(false)}
        onPick={(i) => {
          setItem(i);
          setSearching(false);
        }}
      />
    );
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const typed = typedNumber(qty);
    if (qty.trim() && (typed === null || Number(typed) <= 0)) return setBad('Give the quantity as a number above zero, for example 250.');
    const change: LineChange = {
      ...(typed !== null && Number(typed) !== Number(line.qty ?? 0) ? { qty: typed } : {}),
      ...(uom.trim() && uom.trim() !== (line.uom ?? '') ? { uom: uom.trim() } : {}),
      ...(item ? { catalogItemId: item.id } : {}),
    };
    if (Object.keys(change).length === 0) return onClose();
    setBad(null);
    onSave(change);
  };

  return (
    <Modal open onClose={onClose} title={`Change line ${line.line_no}`} subtitle={`“${line.raw_text}”`} maxWidthClass="max-w-md">
      <form onSubmit={save}>
        <Problem text={bad ?? problem} />
        <div className="grid grid-cols-2 gap-4">
          <label>
            <span className="label">Quantity</span>
            <input autoFocus inputMode="decimal" className="field" value={qty} onChange={(e) => setQty(e.target.value)} />
          </label>
          <label>
            <span className="label">Unit</span>
            <input className="field" maxLength={40} value={uom} placeholder="EA" onChange={(e) => setUom(e.target.value)} />
          </label>
        </div>
        <div className="mt-4 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <span className="label">Item</span>
            <p className="truncate font-medium">{item?.sku ?? line.sku ?? 'Not chosen'}</p>
            <p className="truncate text-sm text-slate-600">{item?.name ?? line.name}</p>
          </div>
          <button type="button" className="btn" onClick={() => setSearching(true)}>
            Choose another
          </button>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save the line
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function ChangeDetailsDialog({
  poNumber,
  shipTo,
  busy,
  problem,
  onSave,
  onClose,
}: {
  poNumber: string | null;
  /** Left out when the address is fixed by the quote they accepted. */
  shipTo?: string | null;
  busy: boolean;
  problem: string | null;
  onSave: (c: { buyerPoNumber?: string; shipTo?: string }) => void;
  onClose: () => void;
}) {
  const [po, setPo] = useState(poNumber ?? '');
  const [address, setAddress] = useState(shipTo ?? '');
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const change = {
      ...(po.trim() !== (poNumber ?? '') ? { buyerPoNumber: po.trim() } : {}),
      ...(shipTo !== undefined && address.trim() !== (shipTo ?? '') ? { shipTo: address.trim() } : {}),
    };
    if (Object.keys(change).length === 0) return onClose();
    onSave(change);
  };
  return (
    <Modal open onClose={onClose} title={shipTo === undefined ? 'PO number' : 'PO number and address'} maxWidthClass="max-w-md">
      <form onSubmit={save} className="space-y-4">
        <Problem text={problem} />
        <label className="block">
          <span className="label">PO number</span>
          <input autoFocus className="field" maxLength={100} value={po} onChange={(e) => setPo(e.target.value)} />
        </label>
        {shipTo !== undefined && (
          <label className="block">
            <span className="label">Ship to</span>
            <textarea rows={3} className="field" maxLength={500} value={address} onChange={(e) => setAddress(e.target.value)} />
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
