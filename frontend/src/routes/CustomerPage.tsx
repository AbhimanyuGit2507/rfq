import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { ConfirmDialog, Modal, Problem } from '../components/Modal';
import { PageHeader, SectionCard, StatusBadge, Unopened, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { useTeam } from '../lib/team';
import { CustomerMemory } from './CustomerMemory';
import { customerNumber, formatDate, formatMoney, formatQty, formatUnitPrice } from '../lib/format';

interface CustomerDetail {
  /** The name and terms are read from the ERP, and changed there. */
  keptByErp: boolean;
  customer: {
    name: string;
    erp_customer_id: string;
    terms: string | null;
    owner_user_id: string | null;
    owner_name: string | null;
    email_domains: string[];
    contacts: Array<{ id: string; name: string | null; email_norm: string | null }>;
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
  rules: Array<{ id: string }>;
  quotes: Array<{ id: string; rfqId: string | null; quoteNumber: string; status: string; outcome: string | null; total: string | null; createdAt: string }>;
  orders: Array<{ id: string; buyer_po_number: string | null; status: string; created_at: string }>;
}

/** Whose customer it is. New requests from them go to that person. */
function Rep({ id, owner, ownerName }: { id: string; owner: string | null; ownerName: string | null }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { can } = useAuth();
  const { data: team } = useTeam();
  const [saving, setSaving] = useState(false);
  if (!can('rules:manage')) return <p className={ownerName ? 'font-semibold' : 'text-slate-600'}>{ownerName ?? 'Unassigned. Every rep sees their requests.'}</p>;

  const choose = async (ownerUserId: string | null) => {
    setSaving(true);
    try {
      await apiFetch(`/v1/customers/${id}`, { method: 'PATCH', body: JSON.stringify({ ownerUserId }) });
      notify('success', 'New requests from them go to the rep you chose');
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rep was not saved. Try again.');
    } finally {
      setSaving(false);
      void qc.invalidateQueries({ queryKey: ['customers'] });
    }
  };
  const people = team?.items ?? [];
  return (
    <>
      <select aria-label="Sales rep" className="field" disabled={saving} value={owner ?? ''} onChange={(e) => void choose(e.target.value || null)}>
        <option value="">Nobody yet</option>
        {owner && !people.some((p) => p.id === owner) && <option value={owner}>{ownerName} (not here yet)</option>}
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <p className="mt-1 text-xs text-slate-600">Their new requests go to this person.</p>
    </>
  );
}

const day = formatDate;
const addressText = (a: unknown) =>
  typeof a === 'string' ? a : Object.values((a ?? {}) as Record<string, unknown>).filter(Boolean).join(', ');
const none = (text: string) => <p className="text-sm text-slate-600">{text}</p>;

/** Everything about one buyer, so a rep can answer them without searching. */
export function CustomerPage() {
  const { id } = useParams();
  const canManage = useAuth().can('rules:manage');
  const [editing, setEditing] = useState(false);
  const { data, error, refetch } = useQuery({
    queryKey: ['customers', id],
    queryFn: () => apiFetch<CustomerDetail>(`/v1/customers/${id}`),
  });

  if (!data) return <Unopened what="the customer" error={error} onRetry={() => void refetch()} back={{ to: '/customers', label: 'All customers' }} />;
  const { customer, history, quotes, orders } = data;

  return (
    <div className="min-h-full">
      <PageHeader
        title={customer.name}
        subtitle={[`Customer ${customerNumber(customer.erp_customer_id)}`, customer.terms, customer.email_domains.join(', ')].filter(Boolean).join(', ')}
        actions={
          <>
            <Link to="/customers" className="btn">
              All customers
            </Link>
            {canManage && (
              <button type="button" className="btn" onClick={() => setEditing(true)}>
                Edit details
              </button>
            )}
          </>
        }
      />
      <div className="page grid gap-5 lg:grid-cols-3">
        <div className="min-w-0 space-y-5 lg:col-span-2">
          <SectionCard title="Frequently quoted items">
            {!history.length ? (
              none('Nothing yet. Items appear here after a quote to them is sent.')
            ) : (
              <div tabIndex={0} role="region" aria-label="Table" className="overflow-x-auto">
                <table className="w-full text-left">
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
          <SectionCard title="Sales rep">
            <Rep id={id!} owner={customer.owner_user_id} ownerName={customer.owner_name} />
          </SectionCard>
          <SectionCard title="Contacts">
            <Contacts id={id!} contacts={customer.contacts} canManage={canManage} />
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
                    <Link to={`/orders/${o.id}`} className="link">
                      {o.buyer_po_number || 'No PO number'}
                    </Link>
                    <span className="ml-2 text-slate-600">{day(o.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          <CustomerMemory key={id} customerId={id!} customerName={customer.name} />
        </div>
      </div>
      {editing && <EditCustomer id={id!} customer={customer} keptByErp={data.keptByErp} onClose={() => setEditing(false)} />}
    </div>
  );
}

/** Saves something about a customer. Null when it worked, else why not. */
function useSave(id: string) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const save = async (path: string, method: string, body?: unknown) => {
    setBusy(true);
    try {
      await apiFetch(`/v1/customers/${id}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      await qc.invalidateQueries({ queryKey: ['customers'] });
      return null;
    } catch (err) {
      return err instanceof ApiError ? err.message : 'This was not saved. Check your connection and try again.';
    } finally {
      setBusy(false);
    }
  };
  return { save, busy };
}

function EditCustomer({ id, customer, keptByErp, onClose }: { id: string; customer: CustomerDetail['customer']; keptByErp: boolean; onClose: () => void }) {
  const { notify } = useToast();
  const { save, busy } = useSave(id);
  const [name, setName] = useState(customer.name);
  const [terms, setTerms] = useState(customer.terms ?? '');
  const [domains, setDomains] = useState(customer.email_domains.join(', '));
  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const emailDomains = domains.split(/[\s,;]+/).filter(Boolean);
    const why = await save('', 'PATCH', { emailDomains, ...(keptByErp ? {} : { name, terms: terms.trim() || null }) });
    if (why) return setProblem(why);
    notify('success', 'Customer saved');
    onClose();
  };
  return (
    <Modal open onClose={onClose} title={customer.name} subtitle={keptByErp ? 'The name and payment terms come from your ERP. Change them there.' : undefined}>
      <Problem text={problem} />
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        {!keptByErp && (
          <>
            <label className="block">
              <span className="label">Company name</span>
              <input required maxLength={200} className="field" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="block">
              <span className="label">Payment terms</span>
              <input maxLength={100} className="field" placeholder="Net 30" value={terms} onChange={(e) => setTerms(e.target.value)} />
            </label>
          </>
        )}
        <label className="block">
          <span className="label">Email domains</span>
          <input className="field" placeholder="theircompany.com, theirothername.com" value={domains} onChange={(e) => setDomains(e.target.value)} />
          <span className="mt-1 block text-xs text-slate-600">Requests from these domains are matched to this customer.</span>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save customer
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Contacts({ id, contacts, canManage }: { id: string; contacts: CustomerDetail['customer']['contacts']; canManage: boolean }) {
  const { notify } = useToast();
  const { save, busy } = useSave(id);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [leaving, setLeaving] = useState<CustomerDetail['customer']['contacts'][number] | null>(null);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const why = await save('/contacts', 'POST', { name: name.trim(), email: email.trim() });
    if (why) return notify('error', why);
    setName('');
    setEmail('');
    setAdding(false);
  };
  return (
    <>
      {!contacts.length ? (
        none('No contacts yet.')
      ) : (
        <ul className="space-y-2 text-sm">
          {contacts.map((c) => (
            <li key={c.id} className="flex items-start justify-between gap-3">
              <span className="min-w-0">
                {c.name && <span className="block font-medium">{c.name}</span>}
                {c.email_norm && (
                  <a href={`mailto:${c.email_norm}`} className="link break-all">
                    {c.email_norm}
                  </a>
                )}
              </span>
              {canManage && (
                <button type="button" className="link shrink-0" aria-label={`Remove ${c.name ?? c.email_norm}`} onClick={() => setLeaving(c)}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage &&
        (adding ? (
          <form onSubmit={(e) => void add(e)} className="mt-3 space-y-2">
            <input aria-label="Name of the contact" placeholder="Name" required className="field" value={name} onChange={(e) => setName(e.target.value)} />
            <input aria-label="Email of the contact" type="email" required placeholder="Email" className="field" value={email} onChange={(e) => setEmail(e.target.value)} />
            <div className="flex gap-2">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Add contact
              </button>
              <button type="button" className="btn" onClick={() => setAdding(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="btn mt-3" onClick={() => setAdding(true)}>
            Add a contact
          </button>
        ))}
      {leaving && (
        <ConfirmDialog
          title={`Remove ${leaving.name ?? leaving.email_norm}?`}
          text="Requests from this address are then matched by the email domain only."
          action="Remove contact"
          onClose={() => setLeaving(null)}
          onConfirm={async () => {
            const why = await save(`/contacts/${leaving.id}`, 'DELETE');
            if (why) notify('error', why);
            setLeaving(null);
          }}
        />
      )}
    </>
  );
}
