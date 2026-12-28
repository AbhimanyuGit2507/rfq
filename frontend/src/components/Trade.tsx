import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { PRODUCTS } from '../lib/words';
import { problemText } from './ListImport';
import { useToast } from './ui';

const nameOf = (id: string) => (PRODUCTS.find(([p]) => p === id)?.[1] ?? id).replace(', inch and metric', '').toLowerCase().replace('mostly ', '');

/** What the company sells: its items and its buyers' requests are read with the rules for it. */
export function useTrade() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [saving, setSaving] = useState(false);
  const { data } = useQuery({ queryKey: ['catalog', 'trade'], queryFn: () => apiFetch<{ trade: string; looksLike: string | null }>('/v1/catalog/trade') });
  const change = async (trade: string) => {
    setSaving(true);
    try {
      await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ verticalPack: trade }) });
      qc.setQueryData(['catalog', 'trade'], { trade, looksLike: null });
      void qc.invalidateQueries({ queryKey: ['settings'] });
      notify('success', 'Saved. Your items are being read again.');
    } catch (err) {
      notify('error', problemText(err, 'The change was not saved. Try again.'));
    } finally {
      setSaving(false);
    }
  };
  return { trade: data?.trade, looksLike: data?.looksLike ?? null, saving, change };
}

export function TradeChoice({ disabled }: { disabled?: boolean }) {
  const { trade, saving, change } = useTrade();
  return (
    <label className="flex flex-wrap items-center gap-2">
      You sell
      <select value={trade ?? ''} disabled={disabled || saving || !trade} onChange={(e) => void change(e.target.value)} className="field w-auto max-w-full py-1.5">
        {!trade && <option value="">Loading…</option>}
        {PRODUCTS.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Shown where the items plainly belong to another trade, or most lines would stay blank without a word why. */
export function WrongTrade() {
  const { trade, looksLike, saving, change } = useTrade();
  if (!trade || !looksLike) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-amber-200 px-4 py-3">
      <p className="min-w-0 flex-1 basis-72">
        {trade === 'general'
          ? `Your items look like ${nameOf(looksLike)}. With the extra rules for them, more lines can be filled in.`
          : `Your items look like ${nameOf(looksLike)}, but they are read as ${nameOf(trade)}. Fewer lines are filled in this way.`}
      </p>
      <button type="button" className="btn" disabled={saving} onClick={() => void change(looksLike)}>
        Use the rules for {nameOf(looksLike)}
      </button>
    </div>
  );
}
