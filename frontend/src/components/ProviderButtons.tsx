import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';

export type ProviderName = 'google' | 'microsoft';
export interface SignInProvider {
  id: ProviderName;
  name: string;
}

/** Which accounts people can sign in with on this server. Empty until its operator has set one up. */
export function useProviders(): SignInProvider[] {
  const { data } = useQuery({
    queryKey: ['auth', 'providers'],
    queryFn: () => apiFetch<{ items: SignInProvider[] }>('/v1/auth/providers'),
    staleTime: Infinity,
  });
  return data?.items ?? [];
}

/** Leaves for the provider's page. It sends the browser back to /sign-in/callback. */
export async function goToProvider(id: ProviderName, step: 'start' | 'connect', body: object = {}): Promise<void> {
  const { url } = await apiFetch<{ url: string }>(`/v1/auth/providers/${id}/${step}`, { method: 'POST', body: JSON.stringify(body) });
  window.location.assign(url);
}

/** Below a form with a password: the other ways to do the same. Nothing at all when there are none. */
export function ProviderButtons({ verb, disabled, choose }: { verb: string; disabled: boolean; choose: (e: React.MouseEvent, id: ProviderName) => void }) {
  const providers = useProviders();
  if (providers.length === 0) return null;
  return (
    <div className="mt-6 space-y-3 border-t border-slate-200 pt-6">
      {providers.map((p) => (
        <button key={p.id} type="button" className="btn w-full justify-center py-2.5 text-sm" disabled={disabled} onClick={(e) => choose(e, p.id)}>
          <ProviderMark id={p.id} /> {verb} with {p.name}
        </button>
      ))}
    </div>
  );
}

/** Their own marks in their own colors, as both ask for on a sign-in button. */
export function ProviderMark({ id }: { id: ProviderName }) {
  return id === 'google' ? (
    <svg aria-hidden="true" viewBox="0 0 48 48" className="h-4 w-4 shrink-0">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  ) : (
    <svg aria-hidden="true" viewBox="0 0 21 21" className="h-4 w-4 shrink-0">
      <path fill="#F25022" d="M0 0h10v10H0z" />
      <path fill="#7FBA00" d="M11 0h10v10H11z" />
      <path fill="#00A4EF" d="M0 11h10v10H0z" />
      <path fill="#FFB900" d="M11 11h10v10H11z" />
    </svg>
  );
}
