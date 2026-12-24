import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';

interface Item {
  id: string;
  sku: string;
  name: string;
  baseUom: string;
  withSku: string;
  times: number;
  of: number;
}

/** Items that were on most earlier quotes with something on this one, and are missing here. */
export function GoesWith({
  quotationId,
  rowVersion,
  disabled,
  onAdd,
}: {
  quotationId: string;
  rowVersion: number;
  disabled: boolean;
  onAdd: (item: Item) => void;
}) {
  const { data } = useQuery({
    queryKey: ['goes-with', quotationId, rowVersion],
    queryFn: () => apiFetch<{ items: Item[] }>(`/v1/quotes/${quotationId}/goes-with`),
  });
  if (!data?.items.length) return null;
  return (
    <section aria-labelledby="goes-with-heading" className="mt-5">
      <h2 id="goes-with-heading" className="px-1 pb-2 text-sm font-semibold">
        Often quoted with these items
      </h2>
      <ul className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
        {data.items.map((i) => (
          <li key={i.id} className="flex items-center gap-4 px-4 py-2.5 text-sm">
            <div className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{i.sku}</span>
              <span className="block truncate text-xs text-slate-600">{i.name}</span>
              <span className="block text-xs text-slate-600">
                On {i.times} of the last {i.of} quotes with {i.withSku}
              </span>
            </div>
            <button type="button" className="btn" disabled={disabled} aria-label={`Add ${i.sku}`} onClick={() => onAdd(i)}>
              Add
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
