import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';

export function useTeam() {
  return useQuery({
    queryKey: ['team'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; name: string }> }>('/v1/team'),
    staleTime: 60_000,
  });
}
