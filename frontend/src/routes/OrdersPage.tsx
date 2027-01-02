import React from 'react';
import { Link } from 'react-router-dom';
import { PackageCheck } from 'lucide-react';
import { HexMark } from '../components/HexMark';
import { DataTable, EmptyState, Listed, PageHeader, StatusBadge } from '../components/ui';
import { formatDate } from '../lib/format';
import { useList } from '../lib/list';

interface OrderListRow {
  id: string;
  buyer_po_number: string | null;
  header?: { source?: string; acceptedBy?: string | null };
  status: string;
  customer: { name: string } | null;
  created_at: string;
  differences: Array<{ id: string; resolved_at: string | null; severity: string }>;
}

export function OrdersPage() {
  const list = useList<OrderListRow>(['orders'], '/v1/orders');

  return (
    <div className="min-h-full">
      <PageHeader title="Orders" subtitle="Purchase orders and online acceptances, checked against the quote they answer." />
      <div className="page">
        <Listed
          list={list}
          what="orders"
          empty={
          <EmptyState
            icon={PackageCheck}
            title="No orders yet"
            description="When a buyer emails a purchase order, it appears here with every difference from your quote."
          />
          }
        >
          {(items) => (
          <DataTable label="Orders">
            <thead>
              <tr>
                <th>Order</th>
                <th className="hidden sm:table-cell">Customer</th>
                <th>Status</th>
                <th className="hidden md:table-cell">Against the quote</th>
                <th className="num hidden sm:table-cell">Received</th>
              </tr>
            </thead>
            <tbody>
              {items.map((o) => {
                const open = o.differences.filter((d) => !d.resolved_at).length;
                return (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/orders/${o.id}`} className="link font-semibold">
                        {o.header?.source === 'buyer_acceptance'
                          ? `Accepted online${o.header.acceptedBy ? ` by ${o.header.acceptedBy}` : ''}${o.buyer_po_number ? `, PO ${o.buyer_po_number}` : ''}`
                          : (o.buyer_po_number ?? 'No PO number')}
                      </Link>
                      <span className="block text-xs text-slate-600 sm:hidden">
                        {o.customer?.name ?? 'Customer not chosen'}, {formatDate(o.created_at)}
                      </span>
                    </td>
                    <td className="hidden sm:table-cell">{o.customer?.name ?? 'Not chosen yet'}</td>
                    <td>
                      <StatusBadge value={o.status} />
                    </td>
                    <td className="hidden md:table-cell">
                      <span className="flex items-center gap-2">
                        <HexMark state={open ? 'open' : 'settled'} />
                        {open === 0 ? 'Agrees' : open === 1 ? '1 difference to resolve' : `${open} differences to resolve`}
                      </span>
                    </td>
                    <td className="num hidden text-slate-600 sm:table-cell">{formatDate(o.created_at)}</td>
                  </tr>
                );
              })}
            </tbody>
          </DataTable>
          )}
        </Listed>
      </div>
    </div>
  );
}
