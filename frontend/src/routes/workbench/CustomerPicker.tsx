import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';

/** Finds one customer among all of them by typing part of the name. */
export function CustomerPicker({ disabled, onPick }: { disabled: boolean; onPick: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const { data, isFetching } = useQuery({
    queryKey: ['customers', 'pick', search.trim()],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; name: string }>; nextCursor: string | null }>(
        `/v1/customers?limit=8&search=${encodeURIComponent(search.trim())}`,
      ),
    placeholderData: (previous) => previous,
  });
  return (
    <div className="max-w-md">
      <input
        type="search"
        aria-label="Find a customer"
        placeholder="Type part of the customer’s name"
        className="field"
        value={search}
        disabled={disabled}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ul className="mt-1 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white" aria-busy={isFetching}>
        {data?.items.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(c.id)}
              className="block w-full truncate px-3 py-2 text-left text-sm font-medium hover:bg-blue-50"
            >
              {c.name}
            </button>
          </li>
        ))}
        {data?.items.length === 0 && <li className="px-3 py-2 text-sm text-slate-600">No customer has that in its name.</li>}
        {data?.nextCursor && <li className="px-3 py-2 text-xs text-slate-600">There are more. Type more of the name.</li>}
      </ul>
    </div>
  );
}
