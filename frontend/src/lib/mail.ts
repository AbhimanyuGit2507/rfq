import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';

export interface MailStatus {
  providers: Array<{ id: 'google' | 'microsoft'; label: string; configured: boolean }>;
  account: { provider: string; address: string; status: 'connected' | 'reconnect' } | null;
}

export function useMail() {
  return useQuery({ queryKey: ['mail'], queryFn: () => apiFetch<MailStatus>('/v1/mail') });
}
