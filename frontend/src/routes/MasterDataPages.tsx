import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Package, Scale, Search, Tags, Users } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { CatalogCheck, CatalogImport } from './CatalogTools';
import { ListImport } from '../components/ListImport';
import { useAuth } from '../lib/auth';
import { EmptyState, PageHeader, SectionCard, StatusBadge, useToast } from '../components/ui';
import { formatMoney } from '../lib/format';
import { aliasSource, ruleName, specText } from '../lib/words';

export function CatalogPage() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const wanted = params.get('q') ?? '';
  const [q, setQ] = useState(wanted);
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
        subtitle="The items quotes are drawn from, and what was read from each name."
        actions={
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="search"
              placeholder="SKU, part number or size"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="w-64 rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs focus:border-blue-500 focus:bg-white focus:outline-none"
            />
          </div>
        }
      />

      <div className="space-y-5 p-6">
        {!data?.items.length ? (
          <EmptyState icon={Package} title="No items found" description="Add a file below, or update items from QuickBooks in Settings." />
        ) : (
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">SKU</th>
                  <th className="px-4 py-2.5">Description</th>
                  <th className="px-4 py-2.5">UOM</th>
                  <th className="px-4 py-2.5 text-right">Stock</th>
                  <th className="px-4 py-2.5 text-right">List Price</th>
                  <th className="px-4 py-2.5 text-right">Cost</th>
                  <th className="px-4 py-2.5">Read from the name</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.items.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50/60">
                    <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-slate-900">{item.sku}</td>
                    <td className="px-4 py-2.5 text-slate-800">{item.name}</td>
                    <td className="px-4 py-2.5 font-mono">{item.base_uom}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600">
                      {item.qty_available_cache ?? '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatMoney(item.list_price)}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-500">
                      {formatMoney(item.standard_cost)}
                    </td>
                    <td className="px-4 py-2.5">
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
            </table>
          </div>
        )}

        <CatalogCheck />

        {can('admin:users') && (
          <SectionCard title="Add items from a file" subtitle="An item whose SKU is already here is updated. Items not in the file stay as they are.">
            <CatalogImport onDone={() => void qc.invalidateQueries({ queryKey: ['catalog'] })} />
          </SectionCard>
        )}
      </div>
    </div>
  );
}

export function CustomersPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const [name, setName] = useState('');
  const [erpId, setErpId] = useState('');
  const [domain, setDomain] = useState('');

  const { data } = useQuery({
    queryKey: ['customers', 'list'],
    queryFn: () =>
      apiFetch<{
        items: Array<{ id: string; erp_customer_id: string; name: string; email_domains: string[]; terms: string | null }>;
      }>('/v1/customers'),
  });

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/customers', {
        method: 'POST',
        body: JSON.stringify({ erpCustomerId: erpId, name, emailDomains: domain ? [domain] : [] }),
      });
      setName('');
      setErpId('');
      setDomain('');
      notify('success', 'Customer added');
      void qc.invalidateQueries({ queryKey: ['customers'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The customer was not added. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Customers" subtitle="A buyer is recognized by their email domain." />
      <div className="mx-auto max-w-5xl space-y-5 p-6">
        <SectionCard title="Add a customer">
          <form onSubmit={create} className="flex flex-wrap gap-2.5 text-xs">
            <input required aria-label="Customer number" placeholder="Customer number, e.g. C-200" value={erpId} onChange={(e) => setErpId(e.target.value)} className="w-40 rounded-lg border border-slate-300 px-3 py-1.5" />
            <input required aria-label="Company name" placeholder="Company name" value={name} onChange={(e) => setName(e.target.value)} className="min-w-[200px] flex-1 rounded-lg border border-slate-300 px-3 py-1.5" />
            <input aria-label="Email domain" placeholder="Email domain, e.g. acme.com" value={domain} onChange={(e) => setDomain(e.target.value)} className="w-52 rounded-lg border border-slate-300 px-3 py-1.5" />
            <button type="submit" className="rounded-lg bg-blue-600 px-4 py-1.5 font-semibold text-white hover:bg-blue-700">Add customer</button>
          </form>
        </SectionCard>

        {can('rules:manage') && (
          <SectionCard title="Add customers from a file" subtitle="A customer whose number is already here is updated.">
            <ListImport kind="customers" what={['customer', 'customers']} onDone={() => void qc.invalidateQueries({ queryKey: ['customers'] })} />
          </SectionCard>
        )}
        {can('rules:manage') && (
          <SectionCard title="Add customers’ own part numbers" subtitle="When a buyer writes their number for an item, it is found at once. New ones are also remembered from quotes you approve.">
            <ListImport kind="part_numbers" what={['part number', 'part numbers']} onDone={() => undefined} />
          </SectionCard>
        )}

        {!data?.items.length ? (
          <EmptyState icon={Users} title="No customers yet" />
        ) : (
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Customer number</th>
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Email domains</th>
                  <th className="px-4 py-2.5">Terms</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.items.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50/60">
                    <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-slate-800">{c.erp_customer_id}</td>
                    <td className="px-4 py-2.5 font-medium">
                      <Link to={`/customers/${c.id}`} className="text-blue-700 hover:underline">
                        {c.name}
                      </Link>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-slate-500">{c.email_domains.join(', ') || '—'}</td>
                    <td className="px-4 py-2.5 text-slate-600">{c.terms ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export function AliasesPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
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
          catalog_item: { sku: string; name: string };
        }>;
      }>('/v1/aliases'),
  });

  const setStatus = async (id: string, status: 'active' | 'retired') => {
    try {
      await apiFetch(`/v1/aliases/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify('success', status === 'retired' ? 'Wording retired' : 'Wording approved');
      void qc.invalidateQueries({ queryKey: ['aliases'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The change was not saved. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Remembered wording" subtitle="What buyers call an item, learned from quotes you approved. Retire anything that is wrong." />
      <div className="mx-auto max-w-6xl p-6">
        {!data?.items.length ? (
          <EmptyState icon={Tags} title="Nothing remembered yet" description="Approve a quote and its wording is remembered for that customer." />
        ) : (
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Buyer writes</th>
                  <th className="px-4 py-2.5">Means</th>
                  <th className="px-4 py-2.5">How it was learned</th>
                  <th className="px-4 py-2.5">Times confirmed</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.items.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-2.5 font-medium text-slate-900">{a.raw_text_norm}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-semibold text-blue-700">{a.catalog_item.sku}</td>
                    <td className="px-4 py-2.5 text-slate-500">{aliasSource(a.source)}</td>
                    <td className="px-4 py-2.5 tabular-nums">{a.confirmations}</td>
                    <td className="px-4 py-2.5"><StatusBadge value={a.status} /></td>
                    <td className="px-4 py-2.5 text-right space-x-3">
                      <button type="button" onClick={() => void setStatus(a.id, 'active')} className="font-medium text-emerald-600 hover:underline">Approve</button>
                      <button type="button" onClick={() => void setStatus(a.id, 'retired')} className="font-medium text-red-600 hover:underline">Retire</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

export function PriceRulesPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [pct, setPct] = useState('15');
  const [testResult, setTestResult] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: ['price-rules'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; rule_type: string; priority: number; rule_payload: unknown }>; fromErp: number; fromFile: number }>('/v1/price-rules'),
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
      notify('success', 'Price rule saved');
      void qc.invalidateQueries({ queryKey: ['price-rules'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rule was not saved. Try again.');
    }
  };

  return (
    <div className="min-h-full">
      <PageHeader title="Price rules" subtitle="Used when QuickBooks has no price of its own for the customer." />
      <div className="mx-auto max-w-5xl space-y-5 p-6">
        <SectionCard title="Discount for everyone">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label htmlFor="pct-off" className="font-medium text-slate-700">Percent off list price</label>
            <input id="pct-off" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} className="w-20 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono" />
            <button type="button" onClick={() => void testRule()} className="rounded-lg border border-slate-200 px-3 py-1.5 font-medium hover:bg-slate-50">
              Try it on a $20 item
            </button>
            <button type="button" onClick={() => void createRule()} className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-700">
              Save rule
            </button>
            {testResult && <span className="rounded-md bg-emerald-50 px-2.5 py-1 font-mono font-medium text-emerald-700">{testResult}</span>}
          </div>
        </SectionCard>

        <SectionCard
          title="Prices agreed with customers"
          subtitle="One row for each customer and item. Leave the customer empty for a price everyone gets. A price already here is replaced."
        >
          <ListImport kind="prices" what={['price', 'prices']} onDone={() => void qc.invalidateQueries({ queryKey: ['price-rules'] })} />
          {Boolean(data?.fromFile) && <p className="mt-3 text-sm text-slate-600">{data!.fromFile === 1 ? 'One price from a file is in use.' : `${data!.fromFile.toLocaleString()} prices from files are in use.`}</p>}
        </SectionCard>

        {Boolean(data?.fromErp) && (
          <p className="text-sm text-slate-600">
            {data!.fromErp.toLocaleString()} prices from your QuickBooks price levels are used when QuickBooks cannot be reached. Change them in
            QuickBooks.
          </p>
        )}

        {!data?.items.length ? (
          <EmptyState icon={Scale} title="No price rules" description="Quotes use the contract price from the ERP, or the list price." />
        ) : (
          <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto rounded-xl border border-slate-200/90 bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50/80 text-xs font-semibold text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Rule</th>
                  <th className="px-4 py-2.5">Priority</th>
                  <th className="px-4 py-2.5">Setting</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.items.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2.5 font-semibold text-slate-900">{ruleName(r.rule_type)}</td>
                    <td className="px-4 py-2.5 font-mono tabular-nums">{r.priority}</td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {Object.entries((r.rule_payload ?? {}) as Record<string, unknown>)
                        .map(([k, v]) => specText(k, typeof v === 'object' ? JSON.stringify(v) : v))
                        .join(', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
