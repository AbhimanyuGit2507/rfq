import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { limitProblem, limitsOf, MONEY_LIMITS, MONEY_WORDS, type MoneyKind, type MoneyLimits, whatChanged } from '@cd/contracts';
import { apiFetch, ApiError } from '../api/client';
import { Modal } from '../components/Modal';
import { useToast } from '../components/ui';
import { inUsualCurrency, usualSign } from '../lib/format';

/** Sets from when on something counts as an exception, and says what the report then does. */
export function LimitsForm({ kind, limits, onClose }: { kind: MoneyKind; limits: MoneyLimits; onClose: () => void }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const standard = limitsOf(kind, {});
  const { own } = MONEY_LIMITS[kind];
  const [on, setOn] = useState(limits.on);
  const [amount, setAmount] = useState(String(limits.amount));
  const [value, setValue] = useState(String(limits.value ?? ''));
  const [busy, setBusy] = useState(false);
  const wanted: MoneyLimits = { on, amount: amount.trim() === '' ? NaN : Number(amount), value: own ? (value.trim() === '' ? NaN : Number(value)) : null };
  const problem = limitProblem(kind, wanted);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch('/v1/money/limits', { method: 'POST', body: JSON.stringify({ kind, ...wanted }) });
      await qc.invalidateQueries({ queryKey: ['money'] });
      notify('success', !on ? 'Report turned off' : limits.on ? 'Limits saved' : 'Report turned on');
      onClose();
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'This was not saved. Try again.');
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={MONEY_WORDS[kind].name} subtitle="These limits apply to your whole company.">
      <form onSubmit={(e) => void save(e)} className="space-y-4">
        <label className="flex items-center gap-2.5">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4" />
          Show this report
        </label>
        {on && (
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="limit-amount">
                Leave out amounts under ({usualSign()})
              </label>
              <input id="limit-amount" type="number" inputMode="decimal" min={0} step="any" required value={amount} onChange={(e) => setAmount(e.target.value)} className="field" />
            </div>
            {own && (
              <div>
                <label className="label" htmlFor="limit-own">
                  {own.label}
                  {own.unit === '%' && ' (%)'}
                </label>
                <input id="limit-own" type="number" inputMode="numeric" min={own.min} max={own.max} step={1} required value={value} onChange={(e) => setValue(e.target.value)} className="field" />
              </div>
            )}
          </div>
        )}
        <p className={problem ? 'text-red-700' : 'text-slate-600'} aria-live="polite">
          {(problem && inUsualCurrency(problem)) ?? (on ? inUsualCurrency(MONEY_WORDS[kind].how(wanted)) : 'Its open exceptions disappear until you turn it on again. Resolved and dismissed ones stay.')}
        </p>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="btn btn-primary" disabled={busy || Boolean(problem)}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {!problem && whatChanged(kind, wanted) && (
            <button
              type="button"
              className="btn btn-quiet sm:ml-auto"
              onClick={() => {
                setOn(standard.on);
                setAmount(String(standard.amount));
                setValue(String(standard.value ?? ''));
              }}
            >
              Use the standard limits
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
