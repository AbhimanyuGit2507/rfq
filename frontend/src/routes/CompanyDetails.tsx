import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { More, SectionCard, useToast } from '../components/ui';

type Branding = Partial<Record<'companyName' | 'address' | 'phone' | 'email' | 'footerNote' | 'termsText' | 'logoDataUrl' | 'primaryColor' | 'accentColor', string | null>>;

/** Shrinks a chosen picture to the size a letterhead needs, so it fits in a request and in a PDF. */
async function toLogo(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  let scale = Math.min(1, 320 / bitmap.width, 120 / bitmap.height);
  for (let attempt = 0; attempt < 6; attempt++, scale *= 0.75) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    if (url.length <= 80_000) return url;
  }
  throw new Error('too large');
}

const FIELDS = [
  ['companyName', 'Company name'],
  ['phone', 'Phone'],
  ['email', 'Contact email'],
] as const;

/** As the PDF has them until they are chosen. */
const COLORS = [
  ['primaryColor', 'Main color of your quotes', '#161f57'],
  ['accentColor', 'Second color', '#2d3fb0'],
] as const;

export function CompanyDetails() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [form, setForm] = useState<Branding>({});
  const { data } = useQuery({
    queryKey: ['settings'],
    queryFn: () => apiFetch<{ branding?: Branding }>('/v1/settings'),
  });
  useEffect(() => {
    if (data) setForm(data.branding ?? {});
    // Another setting saved on this page reads the settings again. What is typed here has to survive that.
  }, [data?.branding]);

  const set = (key: keyof Branding, value: string | null) => setForm((f) => ({ ...f, [key]: value }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ branding: form }) });
      notify('success', 'Company details saved');
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ['setup'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The details were not saved. Try again.');
    }
  };

  const chooseLogo = async (file: File | undefined) => {
    if (!file) return;
    try {
      set('logoDataUrl', await toLogo(file));
    } catch {
      notify('error', 'That picture could not be used. Try a smaller PNG or JPEG.');
    }
  };

  return (
    <SectionCard id="company" title="On your quotes">
      <form onSubmit={save} className="grid gap-3 text-sm md:grid-cols-2 [&>*]:min-w-0">
        {FIELDS.map(([key, label]) => (
          <label key={key}>
            <span className="label">{label}</span>
            <input className="field w-full" value={form[key] ?? ''} onChange={(e) => set(key, e.target.value)} />
          </label>
        ))}
        <label>
          <span className="label">Address</span>
          <textarea className="field w-full" rows={3} value={form.address ?? ''} onChange={(e) => set('address', e.target.value)} />
        </label>
        <label className="md:col-span-2">
          <span className="label">Terms and conditions</span>
          <textarea className="field w-full" rows={3} value={form.termsText ?? ''} onChange={(e) => set('termsText', e.target.value)} />
        </label>
        <div className="md:col-span-2">
          <span className="label">Logo</span>
          <div className="flex flex-wrap items-center gap-3">
            {form.logoDataUrl && <img src={form.logoDataUrl} alt="Your logo" className="max-h-14 max-w-48 rounded-lg border border-slate-200 p-1" />}
            <input
              type="file"
              accept="image/png,image/jpeg"
              aria-label="Choose a logo"
              className="max-w-full text-slate-600 file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-slate-300 file:bg-white file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-800 hover:file:border-slate-400"
              onChange={(e) => void chooseLogo(e.target.files?.[0])}
            />
            {form.logoDataUrl && (
              <button type="button" className="btn" onClick={() => set('logoDataUrl', null)}>
                Remove logo
              </button>
            )}
          </div>
        </div>
        <div className="md:col-span-2">
          <More label="Footer and colors">
            <label>
              <span className="label">Quote footer</span>
              <input className="field w-full" value={form.footerNote ?? ''} onChange={(e) => set('footerNote', e.target.value)} />
            </label>
            {COLORS.map(([key, label, usual]) => (
              <label key={key} className="flex items-center gap-3">
                <input type="color" className="h-9 w-12 cursor-pointer rounded border border-slate-300 bg-white p-0.5" value={form[key] ?? usual} onChange={(e) => set(key, e.target.value)} />
                {label}
              </label>
            ))}
          </More>
        </div>
        <div className="md:col-span-2">
          <button type="submit" className="btn btn-primary">
            Save company details
          </button>
        </div>
      </form>
    </SectionCard>
  );
}
