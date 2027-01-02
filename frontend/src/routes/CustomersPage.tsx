import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { ListImport } from '../components/ListImport';
import { Modal } from '../components/Modal';
import { useAuth } from '../lib/auth';
import { DataTable, EmptyState, Loading, LoadFailed, PageHeader, SearchField, useToast } from '../components/ui';
import { customerNumber, formatDate } from '../lib/format';

interface CustomerRow {
  owner_name: string | null;
  id: string;
  erp_customer_id: string;
  name: string;
  email_domains: string[];
  terms: string | null;
  quote_count: number;
  last_quoted_at: string | null;
}

export function CustomersPage() {
  const qc = useQueryClient();
  const { can } = useAuth();
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<'one' | 'file' | null>(null);

  const { data, isError, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ['customers', 'list', search],
    initialPageParam: '',
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) =>
      apiFetch<{ items: CustomerRow[]; nextCursor: string | null }>(
        `/v1/customers?${new URLSearchParams({ ...(search.trim() ? { search: search.trim() } : {}), ...(pageParam ? { cursor: pageParam } : {}) })}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const items = data?.pages.flatMap((p) => p.items) ?? [];
  const added = () => void qc.invalidateQueries({ queryKey: ['customers'] });

  return (
    <div className="min-h-full">
      <PageHeader
        title="Customers"
        subtitle="Buyers are identified by their email domain."
        actions={
          <>
            <SearchField label="Search customers" placeholder="Name, number or email domain" value={search} onChange={setSearch} />
            {can('rules:manage') && (
              <>
                <button type="button" className="btn" onClick={() => setOpen('file')}>
                  Import
                </button>
                <button type="button" className="btn btn-primary" onClick={() => setOpen('one')}>
                  Add a customer
                </button>
              </>
            )}
          </>
        }
      />
      <div className="page space-y-4">
        {!data ? (
          isError ? (
            <LoadFailed what="customers" onRetry={() => void refetch()} />
          ) : (
            <Loading what="customers" />
          )
        ) : !items.length ? (
          <EmptyState
            icon={Users}
            title={search ? `Nothing matches “${search}”` : 'No customers yet'}
            description={search ? undefined : 'Add them one at a time, from a spreadsheet, or from your ERP in Settings.'}
            action={
              !search && can('rules:manage') ? (
                <button type="button" className="btn btn-primary" onClick={() => setOpen('file')}>
                  Import customers
                </button>
              ) : undefined
            }
          />
        ) : (
          <>
            <DataTable label="Customers">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th className="hidden md:table-cell">Email domains</th>
                  <th className="hidden sm:table-cell">Rep</th>
                  <th className="hidden lg:table-cell">Terms</th>
                  <th className="num">Quotes</th>
                  <th className="num hidden sm:table-cell">Last quoted</th>
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link to={`/customers/${c.id}`} className="link font-semibold">
                        {c.name}
                      </Link>
                      <span className="block text-xs text-slate-600">{customerNumber(c.erp_customer_id)}</span>
                    </td>
                    <td className="hidden break-all md:table-cell">{c.email_domains.join(', ') || <span className="text-slate-600">None, not identified</span>}</td>
                    <td className="hidden sm:table-cell">{c.owner_name}</td>
                    <td className="hidden lg:table-cell">{c.terms}</td>
                    <td className="num">{c.quote_count.toLocaleString()}</td>
                    <td className="num hidden text-slate-600 sm:table-cell">{c.last_quoted_at ? formatDate(c.last_quoted_at) : 'Never'}</td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
            {hasNextPage && (
              <button type="button" className="btn" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                {isFetchingNextPage ? 'Loading…' : 'Show more'}
              </button>
            )}
          </>
        )}
      </div>

      <Modal open={open === 'one'} onClose={() => setOpen(null)} title="Add a customer">
        <CustomerForm
          onDone={() => {
            setOpen(null);
            added();
          }}
        />
      </Modal>
      <Modal open={open === 'file'} onClose={() => setOpen(null)} title="Import customers" maxWidthClass="max-w-3xl">
        <div className="space-y-6">
          <section>
            <h2 className="font-semibold">Customers</h2>
            <p className="mb-3 text-slate-600">A customer whose number is already here is updated. A column with the sales rep’s name or email decides who gets their requests.</p>
            <ListImport kind="customers" what={['customer', 'customers']} onDone={added} />
          </section>
          <section className="border-t border-slate-200 pt-5">
            <h2 className="font-semibold">Customer part numbers</h2>
            <p className="mb-3 text-slate-600">
              When a buyer writes their number for an item, it is found at once. New ones are also remembered from quotes you approve.
            </p>
            <ListImport kind="part_numbers" what={['part number', 'part numbers']} onDone={() => undefined} />
          </section>
        </div>
      </Modal>
    </div>
  );
}

function CustomerForm({ onDone }: { onDone: () => void }) {
  const { notify } = useToast();
  const [form, setForm] = useState({ erpCustomerId: '', name: '', domain: '', terms: '' });
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    const { domain, terms, ...rest } = form;
    try {
      await apiFetch('/v1/customers', {
        method: 'POST',
        body: JSON.stringify({ ...rest, terms: terms.trim() || null, emailDomains: domain.trim() ? [domain.trim().replace(/^.*@/, '')] : [] }),
      });
      setForm({ erpCustomerId: '', name: '', domain: '', terms: '' });
      notify('success', 'Customer added');
      onDone();
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The customer was not added. Try again.');
    }
  };

  return (
    <form onSubmit={create} className="space-y-4">
      <label className="block">
        <span className="label">Company name</span>
        <input required className="field" value={form.name} onChange={set('name')} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">Customer number in your ERP</span>
          <input required className="field" placeholder="C-200" value={form.erpCustomerId} onChange={set('erpCustomerId')} />
        </label>
        <label className="block">
          <span className="label">Payment terms (optional)</span>
          <input className="field" placeholder="Net 30" value={form.terms} onChange={set('terms')} />
        </label>
      </div>
      <label className="block">
        <span className="label">Email domain (optional)</span>
        <input className="field" placeholder="theircompany.com" value={form.domain} onChange={set('domain')} />
        <span className="mt-1 block text-xs text-slate-600">Requests from this domain are matched to this customer.</span>
      </label>
      <button type="submit" className="btn btn-primary">
        Add customer
      </button>
    </form>
  );
}
