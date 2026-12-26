import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../api/client';

/** The server shows no more than this at once. */
const MOST = 500;

/** A list that starts short and can be made longer. */
export function useList<T>(key: readonly unknown[], path: string, step = 50) {
  const [asked, setAsked] = useState({ path, limit: step });
  // Another tab or search starts short again.
  const limit = asked.path === path ? asked.limit : step;
  const query = useQuery({
    queryKey: [...key, limit],
    queryFn: () => apiFetch<{ items: T[]; hasMore?: boolean }>(`${path}${path.includes('?') ? '&' : '?'}limit=${limit}`),
    // The rows stay while more of the same list are fetched.
    placeholderData: (previous, before) => (JSON.stringify(before?.queryKey.slice(0, -1)) === JSON.stringify(key) ? previous : undefined),
  });
  return {
    items: query.data?.items,
    failed: query.isError && !query.data,
    retry: () => void query.refetch(),
    busy: query.isPlaceholderData || query.isRefetching,
    more: query.data?.hasMore ? (limit < MOST ? () => setAsked({ path, limit: Math.min(MOST, limit * 2) }) : 'cut' as const) : null,
  };
}
export type List<T> = ReturnType<typeof useList<T>>;
