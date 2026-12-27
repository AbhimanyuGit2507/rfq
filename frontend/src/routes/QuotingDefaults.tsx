import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { daysText, readDays, usualSign } from '../lib/format';
import { PRODUCTS } from '../lib/words';

export interface QuotingSettings {
  quote_validity_days: number;
  vertical_pack: string;
  region_pack?: 'us' | 'ca' | 'uk';
  require_ship_to: boolean;
  require_due_date: boolean;
  followup_days: number[];
  default_freight: { mode: 'flat' | 'pct'; value: string; label: string } | null;
}

/** What every new quote starts with. */
export function QuotingDefaults({ settings }: { settings: QuotingSettings | undefined }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [form, setForm] = useState({ products: 'fasteners', region: 'us', validity: '30', shipTo: false, dueDate: false, followups: '', freightMode: 'none', freight: '' });
  const set = (change: Partial<typeof form>) => setForm((f) => ({ ...f, ...change }));

  // Compared by what they say, so a change elsewhere on the page does not undo what is typed here.
  const said = settings && JSON.stringify([settings.vertical_pack, settings.region_pack, settings.quote_validity_days, settings.require_ship_to, settings.require_due_date, settings.followup_days, settings.default_freight]);
  useEffect(() => {
    if (!settings) return;
    setForm({
      products: settings.vertical_pack,
      region: settings.region_pack ?? 'us',
      validity: String(settings.quote_validity_days),
      shipTo: settings.require_ship_to,
      dueDate: settings.require_due_date,
      followups: settings.followup_days.join(', '),
      freightMode: settings.default_freight?.mode ?? 'none',
      freight: settings.default_freight ? String(Number(settings.default_freight.value)) : '',
    });
  }, [said]);

  const days = readDays(form.followups);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!days) return notify('error', 'Write the follow-up days as numbers, such as 3, 7, 14.');
    try {
      await apiFetch('/v1/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          verticalPack: form.products,
          regionPack: form.region,
          quoteValidityDays: Number(form.validity) || 30,
          requireShipTo: form.shipTo,
          requireDueDate: form.dueDate,
          followupDays: days,
          defaultFreight: form.freightMode === 'none' ? null : { mode: form.freightMode, value: form.freight.trim(), label: settings?.default_freight?.label ?? 'Freight' },
        }),
      });
      notify('success', 'Settings saved');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['auth', 'me'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The settings were not saved. Try again.');
    }
  };

  return (
    <SectionCard title="Quoting defaults">
      <form onSubmit={(e) => void save(e)} className="space-y-3">
        <label className="block">
          <span className="label">Products</span>
          <select value={form.products} onChange={(e) => set({ products: e.target.value })} className="field">
            {PRODUCTS.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-2 items-end gap-3">
          <label className="block">
            <span className="label">Country</span>
            <select value={form.region} onChange={(e) => set({ region: e.target.value })} className="field">
              <option value="us">United States (USD)</option>
              <option value="ca">Canada (CAD)</option>
              <option value="uk">United Kingdom (GBP)</option>
            </select>
          </label>
          <label className="block">
            <span className="label">Quote validity (days)</span>
            <input type="number" min="1" max="365" required value={form.validity} onChange={(e) => set({ validity: e.target.value })} className="field" />
          </label>
          <label className="block">
            <span className="label">Freight on new quotes</span>
            <select value={form.freightMode} onChange={(e) => set({ freightMode: e.target.value })} className="field">
              <option value="none">None, add it by hand</option>
              <option value="flat">An amount</option>
              <option value="pct">A percent of the quote</option>
            </select>
          </label>
          {form.freightMode !== 'none' && (
            <label className="block">
              <span className="label">{form.freightMode === 'flat' ? `Amount (${usualSign()})` : 'Percent'}</span>
              <input required inputMode="decimal" pattern="\d+(\.\d+)?" title="A number, such as 12.5" value={form.freight} onChange={(e) => set({ freight: e.target.value })} className="field" />
            </label>
          )}
        </div>
        <label className="block">
          <span className="label">Follow-up emails, in business days after a quote is sent</span>
          <input value={form.followups} placeholder="None" onChange={(e) => set({ followups: e.target.value })} className="field" />
          <span className="mt-1 block text-xs text-slate-600">{days?.length ? `Drafted for you to send ${daysText(days)}.` : days ? 'No follow-ups are drafted.' : 'Write up to five numbers, such as 3, 7, 14.'}</span>
        </label>
        <fieldset className="space-y-1">
          <legend className="label">Before a quote is approved, ask for</legend>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={form.shipTo} onChange={(e) => set({ shipTo: e.target.checked })} /> The shipping address
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={form.dueDate} onChange={(e) => set({ dueDate: e.target.checked })} /> The date the buyer needs it by
          </label>
        </fieldset>
        <button type="submit" className="btn btn-primary">
          Save
        </button>
      </form>
    </SectionCard>
  );
}
