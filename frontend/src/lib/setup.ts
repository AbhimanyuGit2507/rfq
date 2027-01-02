import { useQuery } from '@tanstack/react-query';
import { isSetupStep, SETUP_WORDS, type SetupStepId } from '@cd/contracts';
import { apiFetch } from '../api/client';
import { useAuth } from './auth';

/** Where each step is done. */
const WHERE: Record<SetupStepId, { to: string; action: string }> = {
  catalog: { to: '/catalog?add', action: 'Add your items' },
  request: { to: '/inbox?add', action: 'Paste an email' },
  email: { to: '/settings/email', action: 'Open the email settings' },
  company: { to: '/settings', action: 'Add them' },
  team: { to: '/team', action: 'Invite people' },
  customers: { to: '/customers', action: 'Add them' },
  margin: { to: '/settings/quoting', action: 'Choose' },
};

interface Setup {
  steps: Array<{ id: SetupStepId; done: boolean; skipped: boolean }>;
  /** The made-up request a new customer can look at. */
  example: 'none' | 'open' | 'gone';
  reminders: boolean;
}

/** What is left to set up. Only admins are asked. `watch` asks again and again, for the bar that says when a step is done. */
export function useSetup({ watch = false } = {}) {
  const admin = useAuth().can('admin:users');
  const { data, isError, refetch } = useQuery({
    queryKey: ['setup'],
    queryFn: () => apiFetch<Setup>('/v1/settings/setup'),
    enabled: admin,
    refetchInterval: watch ? 4000 : false,
  });
  const all = (data?.steps ?? []).flatMap((s) => (SETUP_WORDS[s.id] ? [{ ...s, ...SETUP_WORDS[s.id], ...WHERE[s.id] }] : []));
  const steps = all.filter((s) => isSetupStep(s.id));
  return {
    /** The three that make it work. */
    steps,
    /** What makes it better, still to do. */
    extras: all.filter((s) => !isSetupStep(s.id) && !s.done),
    next: steps.find((s) => !s.done && !s.skipped),
    settled: steps.filter((s) => s.done || s.skipped).length,
    example: data?.example ?? 'none',
    reminders: data?.reminders ?? true,
    isError,
    refetch,
  };
}

const KEY = 'setup-step';

/** Remembers which step someone left the Setup page for, in this tab only. */
export function rememberStep(id: string | null): void {
  try {
    if (id) sessionStorage.setItem(KEY, id);
    else sessionStorage.removeItem(KEY);
  } catch {
    // A browser that keeps nothing: the bar is then not shown.
  }
}

export function rememberedStep(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}
