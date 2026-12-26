import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Package, Scale, Tags, Users } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { CatalogCheck, CatalogImport } from './CatalogTools';
import { ListImport } from '../components/ListImport';
import { Modal } from '../components/Modal';
import { useAuth } from '../lib/auth';
import { DataTable, EmptyState, Loading, PageHeader, SearchField, StatusBadge, useToast } from '../components/ui';
import { customerNumber, formatDate, formatUnitPrice } from '../lib/format';
import { aliasSource, ruleName, specText } from '../lib/words';

export function CatalogPage() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const wanted = params.get('q') ?? '';
  const [q, setQ] = useState(wanted);
  const [adding, setAdding] = useState(false);
  // Arriving from search while already on this page changes the address, not the component.
  useEffect(() => {
    if (wanted) setQ(wanted);
  }, [wanted]);
  const { can } = useAuth();

  const { data } = useQuery({
    queryKey: ['catalog', 'search', q],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          sku: string;
          mpn: string | null;
          name: string;
          base_uom: string;
          list_price: string | null;
          standard_cost: string | null;
          qty_available_cache: string | null;
          specs: Record<string, unknown>;
        }>;
      }>(`/v1/catalog/search?q=${encodeURIComponent(q)}`),
  });

  return (
    <div className="min-h-full">
      <PageHeader
        title="Catalog"
        subtitle="Your items, with the attributes read from each description."
        actions={
          <>
            <SearchField label="Search the catalog" placeholder="SKU, part number or size" value={q} onChange={setQ} />
            {can('admin:users') && (
              <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
                Import items
              </button>
            )}
          </>
        }
      />

      <div className="page space-y-5">
        {!data?.items.length ? (
          <EmptyState
            icon={Package}
            title={q ? `Nothing matches “${q}”` : 'No items yet'}
            description={q ? 'Try a part number, a size such as 3/8-16, or fewer words.' : 'Add a file, or update items from your ERP in Settings.'}
          />
        ) : (
          <DataTable label="Items">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="num hidden sm:table-cell">In stock</th>
                  <th className="num">List price</th>
                  <th className="num hidden sm:table-cell">Cost</th>
                  <th className="hidden lg:table-cell">Attributes</th>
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
                  </tr>
                ))}
              </tbody>
            </DataTable>
        )}

        <CatalogCheck />

      </div>

      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title="Import items"
        subtitle="An item whose SKU is already here is updated. Items not in the file stay as they are."
        maxWidthClass="max-w-3xl"
      >
        <CatalogImport
          onDone={() => {
            setAdding(false);
            void qc.invalidateQueries({ queryKey: ['catalog'] });
          }}
        />
      </Modal>
    </div>
  );
}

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

  const { data, isLoading, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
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
        {isLoading ? (
          <Loading what="customers" />
        ) : !items.length ? (
          <EmptyState
            icon={Users}
            title={search ? `Nothing matches “${search}”` : 'No customers yet'}
            description={search ? undefined : 'Add them one at a time, from a spreadsheet, or from your ERP in Settings.'}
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

export function AliasesPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const canManage = useAuth().can('aliases:manage');
  const { data } = useQuery({
    queryKey: ['aliases'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          raw_text_norm: string;
          source: string;
          confidence: string;
          confirmations: number;
          status: string;
          customerName: string | null;
          catalog_item: { sku: string; name: string };
        }>;
      }>('/v1/aliases'),
  });

  const setStatus = async (id: string, status: 'active' | 'retired') => {
    try {
      await apiFetch(`/v1/aliases/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify('success', status === 'retired' ? 'Cross-reference deactivated' : 'Cross-reference activated');
      void qc.invalidateQueries({ queryKey: ['aliases'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Cross-references" subtitle={`Buyer descriptions and part numbers matched to your items, learned from approved quotes. ${canManage ? 'Deactivate any that are wrong.' : 'If one is wrong, tell a manager.'}`} />
      <div className="page">
        {!data?.items.length ? (
          <EmptyState icon={Tags} title="No cross-references yet" description="When a quote is approved, the buyer’s descriptions and part numbers are saved for that customer." />
        ) : (
          <DataTable label="Cross-references">
              <thead>
                <tr>
                  <th>Buyer description</th>
                  <th>Your item</th>
                  <th className="hidden md:table-cell">Source</th>
                  <th className="num hidden sm:table-cell">Times confirmed</th>
                  <th className="hidden sm:table-cell">Status</th>
                  <th>
                    <span className="sr-only">Change</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((a) => (
                  <tr key={a.id}>
                    <td>
                      “{a.raw_text_norm}”
                      <span className="block text-xs text-slate-600">{a.customerName ?? 'Every customer'}</span>
                    </td>
                    <td>
                      <span className="block whitespace-nowrap font-semibold">{a.catalog_item.sku}</span>
                      <span className="text-slate-600">{a.catalog_item.name}</span>
                    </td>
                    <td className="hidden text-slate-600 md:table-cell">{aliasSource(a.source)}</td>
                    <td className="num hidden sm:table-cell">{a.confirmations}</td>
                    <td className="hidden sm:table-cell">
                      <StatusBadge value={a.status} />
                    </td>
                    <td className="num">
                      {canManage && a.status !== 'active' && (
                        <button type="button" onClick={() => void setStatus(a.id, 'active')} className="btn">
                          Approve
                        </button>
                      )}
                      {canManage && a.status !== 'retired' && (
                        <button type="button" onClick={() => void setStatus(a.id, 'retired')} className="btn ml-2">
                          Deactivate
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </DataTable>
        )}
      </div>
    </div>
  );
}

export function PriceRulesPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [open, setOpen] = useState<'discount' | 'file' | null>(null);
  const [pct, setPct] = useState('15');
  const [testResult, setTestResult] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: ['price-rules'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; rule_type: string; customer_id: string | null; rule_payload: unknown }>; fromErp: number; fromFile: number }>('/v1/price-rules'),
  });

  const testRule = async () => {
    try {
      const res = await apiFetch<{ unitPrice: string; explanation: string }>('/v1/price-rules/test', {
        method: 'POST',
        body: JSON.stringify({ ruleType: 'PCT_OFF_LIST', rulePayload: { pct } }),
      });
      setTestResult(`${res.unitPrice} (${res.explanation})`);
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rule could not be tested. Try again.');
    }
  };

  const createRule = async () => {
    try {
      await apiFetch('/v1/price-rules', {
        method: 'POST',
        body: JSON.stringify({ ruleType: 'PCT_OFF_LIST', rulePayload: { pct }, priority: 100 }),
      });
      setOpen(null);
      notify('success', 'Price rule saved');
      void qc.invalidateQueries({ queryKey: ['price-rules'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rule was not saved. Try again.');
    }
  };

  const fromErp = data?.fromErp ?? 0;
  const fromFile = data?.fromFile ?? 0;

  return (
    <div className="min-h-full">
      <PageHeader
        title="Price rules"
        subtitle="Used when your ERP has no contract price for the customer."
        actions={
          <>
            <button type="button" className="btn" onClick={() => setOpen('file')}>
              Import contract prices
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setOpen('discount')}>
              Add a discount
            </button>
          </>
        }
      />
      <div className="page space-y-4">
        {!data ? (
          <Loading what="price rules" />
        ) : !data.items.length && !fromErp && !fromFile ? (
          <EmptyState icon={Scale} title="No price rules" description="Quotes use the contract price from the ERP, or the list price." />
        ) : (
          <DataTable label="Price rules">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Effect</th>
                <th className="hidden sm:table-cell">Applies to</th>
              </tr>
            </thead>
            <tbody>
              {fromFile > 0 && (
                <tr>
                  <td className="font-semibold">Contract prices</td>
                  <td>{fromFile === 1 ? 'One price from a file' : `${fromFile.toLocaleString()} prices from files`}</td>
                  <td className="hidden sm:table-cell">The customer in the file, or everyone</td>
                </tr>
              )}
              {fromErp > 0 && (
                <tr>
                  <td className="font-semibold">Price levels in your ERP</td>
                  <td>{fromErp.toLocaleString()} prices, used when the ERP cannot be reached. Change them there.</td>
                  <td className="hidden sm:table-cell">Customers on that level</td>
                </tr>
              )}
              {data.items.map((r) => (
                <tr key={r.id}>
                  <td className="font-semibold">{ruleName(r.rule_type)}</td>
                  <td>
                    {Object.entries((r.rule_payload ?? {}) as Record<string, unknown>)
                      .map(([k, v]) => specText(k, typeof v === 'object' ? JSON.stringify(v) : v))
                      .join(', ')}
                  </td>
                  <td className="hidden sm:table-cell">{r.customer_id ? 'One customer' : 'Everyone without a price of their own'}</td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </div>

      <Modal open={open === 'discount'} onClose={() => setOpen(null)} title="Add a discount" subtitle="Everyone gets it, unless they have a price of their own.">
        <label className="block">
          <span className="label">Percent off list price</span>
          <input inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} className="field max-w-28" />
        </label>
        {testResult && (
          <p role="status" className="mt-3 rounded-lg bg-blue-50 px-3 py-2">
            A $20 item would be quoted at {testResult}
          </p>
        )}
        <div className="mt-5 flex flex-wrap gap-2">
          <button type="button" onClick={() => void createRule()} className="btn btn-primary">
            Save rule
          </button>
          <button type="button" onClick={() => void testRule()} className="btn">
            Try it on a $20 item
          </button>
        </div>
      </Modal>
      <Modal
        open={open === 'file'}
        onClose={() => setOpen(null)}
        title="Contract prices"
        subtitle="One row for each customer and item. Leave the customer empty for a price everyone gets. A price already here is replaced."
        maxWidthClass="max-w-3xl"
      >
        <ListImport
          kind="prices"
          what={['price', 'prices']}
          onDone={() => {
            setOpen(null);
            void qc.invalidateQueries({ queryKey: ['price-rules'] });
          }}
        />
      </Modal>
    </div>
  );
}
