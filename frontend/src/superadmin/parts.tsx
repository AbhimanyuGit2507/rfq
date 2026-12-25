import React from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/client';
import { useToast } from '../components/ui';
import { STANDING, standingOf, type Workspace } from './data';

export function StandingBadge({ w }: { w: Workspace }) {
  const { label, tone } = STANDING[standingOf(w)];
  return <span className={`inline-flex whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${tone}`}>{label}</span>;
}

/** One change: says how it went and reads everything again. */
export function useAct<V = void, R = unknown>(work: (v: V) => Promise<R>, said: string | ((r: R) => string), done?: (r: R) => void) {
  const qc = useQueryClient();
  const { notify } = useToast();
  return useMutation({
    mutationFn: work,
    onSuccess: (r) => {
      notify('success', typeof said === 'string' ? said : said(r));
      void qc.invalidateQueries({ queryKey: ['operator'] });
      done?.(r);
    },
    onError: (err) => notify('error', err instanceof ApiError ? err.message : 'Nothing was changed. Check your connection and try again.'),
  });
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactElement<{ id?: string }> }) {
  const id = React.useId();
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {React.cloneElement(children, { id })}
      {hint && <p className="mt-1 text-xs text-slate-600">{hint}</p>}
    </div>
  );
}

export function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="px-5 py-4">
      <dt className="text-xs text-slate-600">{label}</dt>
      <dd className="wide mt-0.5 text-xl font-semibold tabular-nums">{value}</dd>
      {hint && <dd className="text-xs text-slate-600">{hint}</dd>}
    </div>
  );
}
