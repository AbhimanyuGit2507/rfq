import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { PageHeader, SectionCard, StatusBadge } from '../components/ui';
import { customerNumber, formatMoney, formatQty, formatUnitPrice } from '../lib/format';

interface CustomerDetail {
  customer: {
    name: string;
    erp_customer_id: string;
    terms: string | null;
    email_domains: string[];
    contacts: Array<{ id: string; name: string | null; email: string }>;
    ship_tos: Array<{ id: string; label: string | null; address: unknown }>;
  };
  history: Array<{
    id: string;
    order_count: number;
    last_qty: string | null;
    last_price: string | null;
    last_date: string | null;
    catalog_item: { sku: string; name: string };
  }>;
  aliases: Array<{ id: string; raw_text_norm: string; catalog_item: { sku: string } }>;
  rules: Array<{ id: string }>;
  quotes: Array<{ id: string; rfqId: string | null; quoteNumber: string; status: string; outcome: string | null; total: string | null; createdAt: string }>;
  orders: Array<{ id: string; buyer_po_number: string | null; status: string; created_at: string }>;
}

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const addressText = (a: unknown) =>
  typeof a === 'string' ? a : Object.values((a ?? {}) as Record<string, unknown>).filter(Boolean).join(', ');
const none = (text: string) => <p className="text-sm text-slate-600">{text}</p>;

/** Everything about one buyer, so a rep can answer them without searching. */
export function CustomerPage() {
  const { id } = useParams();
  const { data, error } = useQuery({
    queryKey: ['customers', id],
    queryFn: () => apiFetch<CustomerDetail>(`/v1/customers/${id}`),
  });

  if (error) return <p className="p-6 text-slate-700">That customer was not found.</p>;
  if (!data) return <p className="p-6 text-slate-600">Loading…</p>;
  const { customer, history, quotes, orders, aliases } = data;

  return (
    <div className="min-h-full">
      <PageHeader
        title={customer.name}
        subtitle={[`Customer ${customerNumber(customer.erp_customer_id)}`, customer.terms, customer.email_domains.join(', ')].filter(Boolean).join(', ')}
        actions={
          <Link to="/customers" className="btn">
            All customers
          </Link>
        }
      />
      <div className="mx-auto grid max-w-6xl gap-5 px-4 pb-10 sm:px-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-5 lg:col-span-2">
          <SectionCard title="What they usually buy">
            {!history.length ? (
              none('Nothing yet. Items appear here after a quote to them is sent.')
            ) : (
              <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-slate-600">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">Item</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Last quantity</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Last price</th>
                      <th className="py-1.5 text-right font-medium">Times</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {history.map((h) => (
                      <tr key={h.id}>
                        <td className="py-2 pr-3">
                          <span className="font-semibold">{h.catalog_item.sku}</span>
                          <span className="block text-slate-600">{h.catalog_item.name}</span>
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums">{h.last_qty ? formatQty(h.last_qty) : ''}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">
                          {h.last_price ? formatUnitPrice(h.last_price) : ''}
                          {h.last_date && <span className="block text-xs text-slate-500">{day(h.last_date)}</span>}
                        </td>
                        <td className="py-2 text-right tabular-nums">{h.order_count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SectionCard>

          <SectionCard title="Quotes">
            {!quotes.length ? (
              none('No quotes yet.')
            ) : (
              <ul className="divide-y divide-slate-100 text-sm">
                {quotes.map((q) => (
                  <li key={q.id}>
                    <Link
                      to={q.rfqId && ['draft', 'in_review', 'awaiting_approval'].includes(q.status) ? `/rfq/${q.rfqId}` : `/quote/${q.id}/preview`}
                      className="flex flex-wrap items-center justify-between gap-3 py-2 hover:bg-blue-50">
                      <span>
                        <span className="font-semibold">{q.quoteNumber}</span>
                        <span className="ml-2 text-slate-600">{day(q.createdAt)}</span>
                      </span>
                      <span className="flex items-center gap-3">
                        <StatusBadge value={q.outcome ?? q.status} />
                        <span className="w-24 text-right font-semibold tabular-nums">{formatMoney(q.total)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>

        <div className="min-w-0 space-y-5">
          <SectionCard title="People">
            {!customer.contacts.length ? (
              none('No contacts yet.')
            ) : (
              <ul className="space-y-2 text-sm">
                {customer.contacts.map((c) => (
                  <li key={c.id}>
                    {c.name && <span className="block font-medium">{c.name}</span>}
                    <a href={`mailto:${c.email}`} className="break-all text-blue-700 underline">
                      {c.email}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          {customer.ship_tos.length > 0 && (
            <SectionCard title="Delivery addresses">
              <ul className="space-y-2 text-sm">
                {customer.ship_tos.map((s) => (
                  <li key={s.id}>
                    {s.label && <span className="block font-medium">{s.label}</span>}
                    <span className="text-slate-600">{addressText(s.address)}</span>
                  </li>
                ))}
              </ul>
            </SectionCard>
          )}
          <SectionCard title="Orders">
            {!orders.length ? (
              none('No orders yet.')
            ) : (
              <ul className="space-y-1.5 text-sm">
                {orders.map((o) => (
                  <li key={o.id}>
                    <Link to={`/orders/${o.id}`} className="text-blue-700 underline">
                      {o.buyer_po_number || 'No PO number'}
                    </Link>
                    <span className="ml-2 text-slate-600">{day(o.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          <SectionCard title="Their words">
            {!aliases.length ? (
              none('Nothing remembered yet.')
            ) : (
              <ul className="space-y-1.5 text-sm">
                {aliases.map((a) => (
                  <li key={a.id}>
                    {a.raw_text_norm} <span className="text-slate-600">means {a.catalog_item.sku}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}
