import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, ApiError } from '../api/client';
import { Modal, Problem } from '../components/Modal';
import { formatUnitPrice, usualSign } from '../lib/format';

interface Found {
  id: string;
  name: string;
}

/** Finds one of many by typing part of it. */
function Pick({ label, placeholder, chosen, find, onChoose }: { label: string; placeholder: string; chosen: Found | null; find: (text: string) => Promise<Found[]>; onChoose: (f: Found | null) => void }) {
  const [text, setText] = useState('');
  const { data, isError } = useQuery({ queryKey: ['pick', label, text.trim()], queryFn: () => find(text.trim()), enabled: !chosen && text.trim().length > 1, placeholderData: (before) => before });
  if (chosen) {
    return (
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{chosen.name}</span>
        <button type="button" className="btn" onClick={() => onChoose(null)}>
          Change
        </button>
      </p>
    );
  }
  return (
    <div>
      <input type="search" aria-label={label} placeholder={placeholder} className="field" value={text} onChange={(e) => setText(e.target.value)} />
      {isError && <p className="mt-1 text-red-700">The list could not be loaded. Check your connection, then type again.</p>}
      {text.trim().length > 1 && data && (
        <ul className="mt-1 max-h-48 divide-y divide-slate-200 overflow-y-auto rounded-lg border border-slate-200">
          {data.slice(0, 8).map((f) => (
            <li key={f.id}>
              <button type="button" className="block w-full px-3 py-2 text-left hover:bg-blue-50" onClick={() => onChoose(f)}>
                {f.name}
              </button>
            </li>
          ))}
          {data.length === 0 && <li className="px-3 py-2 text-slate-600">Nothing matches.</li>}
        </ul>
      )}
    </div>
  );
}

const findCustomers = async (text: string) => (await apiFetch<{ items: Found[] }>(`/v1/customers?limit=8&search=${encodeURIComponent(text)}`)).items;
const findItems = async (text: string) =>
  (await apiFetch<{ items: Array<{ id: string; sku: string; name: string; base_uom: string }> }>(`/v1/catalog/search?q=${encodeURIComponent(text)}`)).items.map((i) => ({ id: i.id, name: `${i.sku}, ${i.name}`, unit: i.base_uom }));

type Kind = 'off' | 'plus' | 'price';

/** A rule for everyone, one customer or a price level, on everything, a category or one item. */
export function PriceRuleForm({ levels, categories, onSaved, onClose }: { levels: string[]; categories: string[]; onSaved: () => void; onClose: () => void }) {
  const [who, setWho] = useState<'everyone' | 'customer' | 'level'>('everyone');
  const [customer, setCustomer] = useState<Found | null>(null);
  const [level, setLevel] = useState('');
  const [on, setOn] = useState<'all' | 'category' | 'item'>('all');
  const [category, setCategory] = useState('');
  const [item, setItem] = useState<(Found & { unit?: string }) | null>(null);
  const [kind, setKind] = useState<Kind>('off');
  const [value, setValue] = useState('');
  const [tried, setTried] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const number = value.trim();
  const kinds: Array<[Kind, string]> = [['off', 'Percent off list price'], ...(who === 'level' ? [] : [['plus', 'Percent added to cost'] as [Kind, string]]), ...(on === 'item' ? [['price', 'Fixed price'] as [Kind, string]] : [])];
  const way = kinds.some(([k]) => k === kind) ? kind : 'off';
  const complete = /^\d+(\.\d+)?$/.test(number) && (who !== 'customer' || customer) && (who !== 'level' || level.trim()) && (on !== 'item' || item) && (on !== 'category' || category);

  const rule = () => {
    const amount = way === 'price' ? { unit_price: number } : { pct: who === 'level' && Number(number) > 0 ? `-${number}` : number };
    return {
      ruleType: who === 'level' ? 'PRICE_LEVEL' : way === 'off' ? 'PCT_OFF_LIST' : way === 'plus' ? 'COST_PLUS_PCT' : 'FIXED_PRICE',
      rulePayload: who === 'level' ? { level: level.trim(), ...amount } : way === 'price' ? { ...amount, uom: item?.unit ?? 'EA' } : amount,
    };
  };

  const send = async (work: () => Promise<void>, otherwise: string) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : otherwise);
    } finally {
      setBusy(false);
    }
  };
  const attempt = () =>
    send(async () => {
      const { unitPrice } = await apiFetch<{ unitPrice: string }>('/v1/price-rules/test', { method: 'POST', body: JSON.stringify({ ...rule(), ...(who === 'level' ? { priceLevel: level.trim() } : {}) }) });
      setTried(formatUnitPrice(unitPrice));
    }, 'The rule could not be tested. Try again.');
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void send(async () => {
      await apiFetch('/v1/price-rules', {
        method: 'POST',
        body: JSON.stringify({ ...rule(), priority: 100, customerId: who === 'customer' ? customer!.id : null, catalogItemId: on === 'item' ? item!.id : null, categoryCode: on === 'category' ? category : null }),
      });
      onSaved();
    }, 'The rule was not saved. Try again.');
  };
  /** A price tried before says nothing about the rule as it is now. */
  const change = (work: () => void) => {
    setTried(null);
    work();
  };

  return (
    <Modal open onClose={onClose} title="Add a price rule" subtitle="A price for one customer goes before their price level, and both go before a rule for everyone.">
      <Problem text={problem} />
      <form onSubmit={save} className="space-y-4 text-sm">
        <fieldset className="space-y-2">
          <label className="block">
            <span className="label">For</span>
            <select className="field" value={who} onChange={(e) => change(() => setWho(e.target.value as typeof who))}>
              <option value="everyone">Everyone without a price of their own</option>
              <option value="customer">One customer</option>
              <option value="level">Customers on a price level</option>
            </select>
          </label>
          {who === 'customer' && <Pick label="Find the customer" placeholder="Type part of the customer’s name" chosen={customer} find={findCustomers} onChoose={setCustomer} />}
          {who === 'level' && (
            <label className="block">
              <span className="label">Price level, as it is written on the customers</span>
              <input required className="field" list="price-levels" value={level} onChange={(e) => change(() => setLevel(e.target.value))} />
              <datalist id="price-levels">
                {levels.map((l) => (
                  <option key={l} value={l} />
                ))}
              </datalist>
            </label>
          )}
        </fieldset>
        <fieldset className="space-y-2">
          <label className="block">
            <span className="label">On</span>
            <select className="field" value={on} onChange={(e) => change(() => setOn(e.target.value as typeof on))}>
              <option value="all">All items</option>
              {categories.length > 0 && <option value="category">One category</option>}
              <option value="item">One item</option>
            </select>
          </label>
          {on === 'category' && (
            <select aria-label="Category" className="field" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">Choose a category</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}
          {on === 'item' && <Pick label="Find the item" placeholder="SKU, part number or size" chosen={item} find={findItems} onChoose={setItem} />}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
          <label className="block">
            <span className="label">Price</span>
            <select className="field" value={way} onChange={(e) => change(() => setKind(e.target.value as Kind))}>
              {kinds.map(([k, name]) => (
                <option key={k} value={k}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">{way === 'price' ? `${usualSign()} per ${item?.unit ?? 'unit'}` : 'Percent'}</span>
            <input required inputMode="decimal" pattern="\d+(\.\d+)?" title="A number, such as 12.5" className="field" value={value} onChange={(e) => change(() => setValue(e.target.value))} />
          </label>
        </div>
        {tried && (
          <p role="status" className="rounded-lg bg-blue-50 px-3 py-2">
            An item with a list price of {usualSign()}20 and a cost of {usualSign()}12 would be quoted at {tried}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={busy || !complete} className="btn btn-primary">
            Save rule
          </button>
          {way !== 'price' && (
            <button type="button" disabled={busy || !/^\d+(\.\d+)?$/.test(number) || (who === 'level' && !level.trim())} className="btn" onClick={() => void attempt()}>
              Try it on a {usualSign()}20 item
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
