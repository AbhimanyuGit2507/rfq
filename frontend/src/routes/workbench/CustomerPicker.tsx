import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../../api/client';

/** Finds one customer among all of them by typing part of the name, or adds one. */
export function CustomerPicker({ disabled, address, onPick }: { disabled: boolean; address?: string | null; onPick: (id: string) => void }) {
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const { data, isFetching, isError } = useQuery({
    queryKey: ['customers', 'pick', search.trim()],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; name: string }>; nextCursor: string | null }>(
        `/v1/customers?limit=8&search=${encodeURIComponent(search.trim())}`,
      ),
    placeholderData: (previous) => previous,
  });
  if (adding) return <NewCustomer name={search.trim()} address={address} disabled={disabled} onAdded={onPick} onCancel={() => setAdding(false)} />;
  return (
    <div className="max-w-md">
      <input
        id="customer-search"
        type="search"
        aria-label="Find a customer"
        placeholder="Type part of the customer’s name"
        className="field"
        value={search}
        disabled={disabled}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ul className="mt-1 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white" aria-busy={isFetching}>
        {isError && <li className="px-3 py-2 text-sm text-red-700">The customers could not be loaded. Check your connection, then type again.</li>}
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
      <button type="button" className="btn btn-quiet -ml-3 mt-1" disabled={disabled} onClick={() => setAdding(true)}>
        Add a new customer
      </button>
    </div>
  );
}

function NewCustomer({
  name: start,
  address,
  disabled,
  onAdded,
  onCancel,
}: {
  name: string;
  address?: string | null;
  disabled: boolean;
  onAdded: (id: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(start);
  const [domain, setDomain] = useState(address?.split('@')[1] ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const made = await apiFetch<{ id: string }>('/v1/customers', {
        method: 'POST',
        body: JSON.stringify({ name, emailDomains: domain.trim() ? [domain] : [] }),
      });
      onAdded(made.id);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The customer was not added. Check your connection and try again.');
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void add(e)} className="max-w-md space-y-3">
      <label className="block">
        <span className="label">Company name</span>
        <input autoFocus required maxLength={200} className="field" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="block">
        <span className="label">Email domain (optional)</span>
        <input className="field" placeholder="theircompany.com" value={domain} onChange={(e) => setDomain(e.target.value)} />
        <span className="mt-1 block text-xs text-slate-600">New requests from this domain are matched to this customer. Leave it empty for Gmail and the like.</span>
      </label>
      <p className="text-xs text-slate-600">Quotes use list prices until the customer is in your ERP too, under the same name.</p>
      {problem && (
        <p role="alert" className="text-sm font-medium text-red-700">
          {problem}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className="btn btn-primary" disabled={busy || disabled}>
          Add customer
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
