import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { SectionCard, useToast } from '../components/ui';
import { PRODUCTS } from '../lib/words';
import { ZONES } from '../lib/zones';

interface Settings {
  vertical_pack: string;
  region_pack?: string;
  timezone: string;
}

const COUNTRIES = [
  ['us', 'United States (USD)'],
  ['ca', 'Canada (CAD)'],
  ['uk', 'United Kingdom (GBP)'],
] as const;

/** What a company says once about itself. Each choice is saved as it is made. */
export function Basics() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [saving, setSaving] = useState(false);
  const { data } = useQuery({ queryKey: ['settings'], queryFn: () => apiFetch<Settings>('/v1/settings') });

  const save = async (change: Record<string, string>) => {
    setSaving(true);
    try {
      await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify(change) });
      notify('success', change.verticalPack ? 'Saved. Your items are being read again.' : 'Saved');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
    }
    await Promise.all([['settings'], ['auth', 'me'], ['catalog', 'trade']].map((queryKey) => qc.invalidateQueries({ queryKey })));
    setSaving(false);
  };

  const choice = (label: string, key: string, value: string | undefined, options: ReadonlyArray<readonly [string, string]>, help?: string) => (
    <label className="block">
      <span className="label">{label}</span>
      <select className="field" disabled={saving || value === undefined} value={value ?? ''} onChange={(e) => void save({ [key]: e.target.value })}>
        {value !== undefined && !options.some(([id]) => id === value) && <option value={value}>{value.replaceAll('_', ' ')}</option>}
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      {help && <span className="mt-1 block text-xs text-slate-600">{help}</span>}
    </label>
  );

  return (
    <SectionCard title="Your business">
      <div className="grid gap-4 md:grid-cols-3">
        {choice('What you sell', 'verticalPack', data?.vertical_pack, PRODUCTS, 'The three named ones add rules for their sizes and materials.')}
        {choice('Country and currency', 'regionPack', data && (data.region_pack ?? 'us'), COUNTRIES)}
        {choice('Time zone', 'timezone', data?.timezone, ZONES, 'For reminders and the weekly email.')}
      </div>
    </SectionCard>
  );
}
