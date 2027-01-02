import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Package } from 'lucide-react';
import { apiFetch } from '../api/client';
import { CatalogCheck, CatalogImport, EditItem, type Item } from './CatalogTools';
import { WrongTrade } from '../components/Trade';
import { Modal } from '../components/Modal';
import { useAuth } from '../lib/auth';
import { DataTable, EmptyState, Loading, LoadFailed, PageHeader, SearchField } from '../components/ui';
import { formatUnitPrice } from '../lib/format';
import { specText } from '../lib/words';

/** A search answers with this many at most. */
const SHOWN = 20;

export function CatalogPage() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const wanted = params.get('q') ?? '';
  const [q, setQ] = useState(wanted);
  const [adding, setAdding] = useState(params.has('add'));
  const [editing, setEditing] = useState<Item | null>(null);
  // Arriving from search while already on this page changes the address, not the component.
  useEffect(() => {
    if (wanted) setQ(wanted);
  }, [wanted]);
  const { can } = useAuth();

  const changed = () => void qc.invalidateQueries({ queryKey: ['catalog'] });

  const { data, isError, refetch } = useQuery({
    queryKey: ['catalog', 'search', q],
    queryFn: () =>
      apiFetch<{ items: Item[]; editable: boolean }>(`/v1/catalog/search?q=${encodeURIComponent(q)}`),
  });
  const canChange = Boolean(data?.editable) && can('rules:manage');
  const hasSpecs = Boolean(data?.items.some((i) => Object.keys(i.specs ?? {}).some((k) => k !== '_src')));

  return (
    <div className="min-h-full">
      <PageHeader
        title="Items"
        subtitle="What you sell, with what Counterdesk read from each description."
        actions={
          <>
            <SearchField label="Search your items" placeholder="SKU, part number or size" value={q} onChange={setQ} />
            {can('admin:users') && (
              <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
                Add items
              </button>
            )}
          </>
        }
      />

      <div className="page space-y-5">
        {can('thresholds:manage') && <WrongTrade />}
        {!data ? (
          isError ? (
            <LoadFailed what="your items" onRetry={() => void refetch()} />
          ) : (
            <Loading what="your items" />
          )
        ) : !data.items.length ? (
          <EmptyState
            icon={Package}
            title={q ? `Nothing matches “${q}”` : 'No items yet'}
            description={q ? 'Try a part number, a size such as 3/8-16, or fewer words.' : 'Add a file, or update items from your ERP in Settings.'}
            action={
              !q && can('admin:users') ? (
                <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
                  Add items
                </button>
              ) : undefined
            }
          />
        ) : (
          <DataTable label="Items">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="num hidden sm:table-cell">In stock</th>
                  <th className="num">List price</th>
                  <th className="num hidden sm:table-cell">Cost</th>
                  {hasSpecs && <th className="hidden lg:table-cell">Read from the name</th>}
                  {canChange && (
                    <th>
                      <span className="sr-only">Change</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <span className="block whitespace-nowrap font-semibold">{item.sku}</span>
                      <span className="text-slate-600">{item.name}</span>
                    </td>
                    <td className="num hidden sm:table-cell">
                      {item.qty_available_cache === null ? 'Not known' : `${Number(item.qty_available_cache).toLocaleString()} ${item.base_uom}`}
                    </td>
                    <td className="num">{item.list_price === null ? 'None' : formatUnitPrice(item.list_price)}</td>
                    <td className="num hidden text-slate-600 sm:table-cell">
                      {item.standard_cost === null ? 'Not known' : formatUnitPrice(item.standard_cost)}
                    </td>
                    {hasSpecs && (
                      <td className="hidden lg:table-cell">
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(item.specs ?? {})
                            .filter(([k]) => k !== '_src')
                            .map(([k, v]) => (
                              <span key={k} className="whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                                {specText(k, v)}
                              </span>
                            ))}
                        </div>
                      </td>
                    )}
                    {canChange && (
                      <td className="num">
                        <button type="button" className="btn" aria-label={`Edit ${item.sku}`} onClick={() => setEditing(item)}>
                          Edit
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </DataTable>
        )}
        {data && data.items.length >= SHOWN && <p className="text-center text-slate-600">The first {SHOWN} are shown. Search to find another item.</p>}

        <CatalogCheck />

      </div>

      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="Add items"
        subtitle="Any price list or export works. Items that are here already are updated, and nothing is removed."
        maxWidthClass="max-w-3xl"
      >
        <CatalogImport
          onSaved={changed}
          onDone={() => setAdding(false)}
        />
      </Modal>
      {editing && (
        <EditItem
          item={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            changed();
          }}
        />
      )}
    </div>
  );
}
