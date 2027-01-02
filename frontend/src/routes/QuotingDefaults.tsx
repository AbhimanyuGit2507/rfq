import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { More, SectionCard, useToast } from '../components/ui';
import { daysText, readDays, usualSign } from '../lib/format';

interface QuotingSettings {
  quote_validity_days: number;
  require_ship_to: boolean;
  require_due_date: boolean;
  followup_days: number[];
  default_freight: { mode: 'flat' | 'pct'; value: string; label: string } | null;
}

/** What every new quote starts with. */
export function QuotingDefaults() {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<QuotingSettings>('/v1/settings') });
  const { notify } = useToast();
  const [form, setForm] = useState({ validity: '30', shipTo: false, dueDate: false, followups: '', freightMode: 'none', freight: '' });
  const set = (change: Partial<typeof form>) => setForm((f) => ({ ...f, ...change }));

  // Compared by what they say, so a change elsewhere on the page does not undo what is typed here.
  const said = settings && JSON.stringify([settings.quote_validity_days, settings.require_ship_to, settings.require_due_date, settings.followup_days, settings.default_freight]);
  useEffect(() => {
    if (!settings) return;
    setForm({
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
          quoteValidityDays: Number(form.validity) || 30,
          requireShipTo: form.shipTo,
          requireDueDate: form.dueDate,
          followupDays: days,
          defaultFreight: form.freightMode === 'none' ? null : { mode: form.freightMode, value: form.freight.trim(), label: settings?.default_freight?.label ?? 'Freight' },
        }),
      });
      notify('success', 'Settings saved');
      void qc.invalidateQueries({ queryKey: ['settings'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The settings were not saved. Try again.');
    }
  };

  return (
    <SectionCard title="New quotes">
      <form onSubmit={(e) => void save(e)} className="space-y-3">
        <label className="block">
          <span className="label">A quote is valid for (days)</span>
          <input type="number" min="1" max="365" required value={form.validity} onChange={(e) => set({ validity: e.target.value })} className="field" />
        </label>
        <label className="block">
          <span className="label">Follow-up emails, in business days after a quote is sent</span>
          <input value={form.followups} placeholder="None" onChange={(e) => set({ followups: e.target.value })} className="field" />
          <span className="mt-1 block text-xs text-slate-600">{days?.length ? `Drafted for you to send ${daysText(days)}.` : days ? 'No follow-ups are drafted.' : 'Write up to five numbers, such as 3, 7, 14.'}</span>
        </label>
        <More>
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
          <fieldset className="space-y-1">
            <legend className="label">Before a quote is approved, ask for</legend>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.shipTo} onChange={(e) => set({ shipTo: e.target.checked })} /> The shipping address
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.dueDate} onChange={(e) => set({ dueDate: e.target.checked })} /> The date the buyer needs it by
            </label>
          </fieldset>
        </More>
        <button type="submit" className="btn btn-primary">
          Save
        </button>
      </form>
    </SectionCard>
  );
}
