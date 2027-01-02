import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Scale } from 'lucide-react';
import { apiFetch, ApiError } from '../api/client';
import { ListImport } from '../components/ListImport';
import { ConfirmDialog, Modal, Problem } from '../components/Modal';
import { DataTable, EmptyState, Loading, LoadFailed, PageHeader, useToast } from '../components/ui';
import { formatUnitPrice, usualSign } from '../lib/format';
import { ruleName } from '../lib/words';
import { PriceRuleForm } from './PriceRuleForm';

interface PriceRule {
  id: string;
  rule_type: string;
  customerName: string | null;
  itemSku: string | null;
  category_code: string | null;
  rule_payload: Record<string, unknown> | null;
}

/** The one number a rule turns on. Rules with a whole table are deleted and made again. */
const NUMBER: Record<string, { key: string; label: () => string }> = {
  PCT_OFF_LIST: { key: 'pct', label: () => 'Percent off list price' },
  COST_PLUS_PCT: { key: 'pct', label: () => 'Percent added to cost' },
  FIXED_PRICE: { key: 'unit_price', label: () => `Unit price (${usualSign()})` },
};
const numberOf = (r: PriceRule) => NUMBER[r.rule_type];
const effectOf = ({ rule_type, rule_payload }: PriceRule) => {
  const p = (rule_payload ?? {}) as { pct?: string; unit_price?: string; uom?: string; level?: string; breaks?: Array<{ min_qty: string; unit_price: string }> };
  const each = p.uom ? ` per ${p.uom.toUpperCase()}` : '';
  if (rule_type === 'COST_PLUS_PCT') return `Cost plus ${p.pct}%`;
  if (p.level && p.pct) return `${Number(p.pct) < 0 ? `${-Number(p.pct)}% off list price` : `List price plus ${Number(p.pct)}%`}`;
  if (p.breaks) return p.breaks.map((b) => `${formatUnitPrice(b.unit_price)}${each} from ${Number(b.min_qty).toLocaleString()}`).join(', ');
  return p.pct ? `${p.pct}% off list price` : `${formatUnitPrice(p.unit_price)}${each}`;
};

const EVERYONE = 'Everyone without a price of their own';
/** Whom a rule is for. */
const forWhom = (r: PriceRule) => r.customerName ?? (typeof r.rule_payload?.level === 'string' ? `Customers on level ${r.rule_payload.level}` : EVERYONE);

function EditRule({ rule, onSaved, onClose }: { rule: PriceRule; onSaved: () => void; onClose: () => void }) {
  const { key, label } = numberOf(rule)!;
  const [value, setValue] = useState(String(rule.rule_payload?.[key] ?? ''));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch(`/v1/price-rules/${rule.id}`, { method: 'PATCH', body: JSON.stringify({ rulePayload: { ...rule.rule_payload, [key]: value.trim() } }) });
      onSaved();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The rule was not saved. Check your connection and try again.');
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={ruleName(rule.rule_type)} subtitle={`Applies to ${rule.customerName ?? 'everyone without a price of their own'}. Quotes already made keep their prices.`}>
      <Problem text={problem} />
      <form onSubmit={(e) => void save(e)} className="space-y-4">
        <label className="block">
          <span className="label">{label()}</span>
          <input autoFocus required inputMode="decimal" pattern="\d+(\.\d+)?" title="A number, such as 12.5" value={value} onChange={(e) => setValue(e.target.value)} className="field max-w-36" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className="btn btn-primary">
            Save rule
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function PriceRulesPage() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [open, setOpen] = useState<'rule' | 'file' | null>(null);
  const [editing, setEditing] = useState<PriceRule | null>(null);
  const [leaving, setLeaving] = useState<PriceRule | null>(null);
  const [emptying, setEmptying] = useState<'everyone' | 'customers' | null>(null);

  const { data, isError, refetch } = useQuery({
    queryKey: ['price-rules'],
    queryFn: () =>
      apiFetch<{ items: PriceRule[]; fromErp: number; fromFile: number; fromFileForAll: number; levels: string[]; categories: string[] }>('/v1/price-rules'),
  });

  const fromErp = data?.fromErp ?? 0;
  const fromFile = data?.fromFile ?? 0;
  const forAll = data?.fromFileForAll ?? 0;
  const files = [
    { who: 'customers' as const, count: fromFile - forAll, said: 'The customers named in the file' },
    { who: 'everyone' as const, count: forAll, said: EVERYONE },
  ].filter((f) => f.count > 0);
  const changed = () => void qc.invalidateQueries({ queryKey: ['price-rules'] });

  return (
    <div className="min-h-full">
      <PageHeader
        title="Prices"
        subtitle="Margins and quantity prices, used when a customer has no price of its own."
        actions={
          <>
            <button type="button" className="btn" onClick={() => setOpen('file')}>
              Import contract prices
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setOpen('rule')}>
              Add a rule
            </button>
          </>
        }
      />
      <div className="page space-y-4">
        {!data ? (
          isError ? (
            <LoadFailed what="price rules" onRetry={() => void refetch()} />
          ) : (
            <Loading what="price rules" />
          )
        ) : !data.items.length && !fromErp && !fromFile ? (
          <EmptyState icon={Scale} title="No price rules" description="Quotes use the contract price from the ERP, or the list price." />
        ) : (
          <DataTable label="Price rules">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Effect</th>
                <th className="hidden sm:table-cell">Applies to</th>
                <th>
                  <span className="sr-only">Change</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {files.map((f) => (
                <tr key={f.who}>
                  <td className="font-semibold">{f.who === 'customers' ? 'Contract prices' : 'Prices from files'}</td>
                  <td>{f.count === 1 ? 'One price from a file' : `${f.count.toLocaleString()} prices from files`}</td>
                  <td className="hidden sm:table-cell">{f.said}</td>
                  <td className="num">
                    <button type="button" className="btn" onClick={() => setEmptying(f.who)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
              {fromErp > 0 && (
                <tr>
                  <td className="font-semibold">Price levels in your ERP</td>
                  <td>{fromErp.toLocaleString()} prices, used when the ERP cannot be reached. Change them there.</td>
                  <td className="hidden sm:table-cell">Customers on that level</td>
                  <td />
                </tr>
              )}
              {data.items.map((r) => (
                <tr key={r.id}>
                  <td className="font-semibold">{ruleName(r.rule_type)}</td>
                  <td>
                    {effectOf(r)}
                  </td>
                  <td className="hidden sm:table-cell">
                    {forWhom(r)}
                    {(r.itemSku ?? r.category_code) && <span className="block text-slate-600">Only for {r.itemSku ?? r.category_code}</span>}
                  </td>
                  <td className="num whitespace-nowrap">
                    {numberOf(r) && (
                      <button type="button" className="btn" onClick={() => setEditing(r)}>
                        Edit
                      </button>
                    )}
                    <button type="button" className="btn ml-2" onClick={() => setLeaving(r)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </div>

      {open === 'rule' && (
        <PriceRuleForm
          levels={data?.levels ?? []}
          categories={data?.categories ?? []}
          onClose={() => setOpen(null)}
          onSaved={() => {
            setOpen(null);
            notify('success', 'Price rule saved');
            changed();
          }}
        />
      )}
      {emptying && (
        <ConfirmDialog
          title={emptying === 'everyone' ? 'Delete the prices for everyone?' : 'Delete all contract prices?'}
          text={`${(emptying === 'everyone' ? forAll : fromFile - forAll).toLocaleString()} prices that came from files are deleted. Quotes already made keep their prices.`}
          action="Delete prices"
          onClose={() => setEmptying(null)}
          onConfirm={async () => {
            try {
              await apiFetch(`/v1/price-rules/from-file?for=${emptying}`, { method: 'DELETE' });
              notify('success', 'Prices deleted');
              changed();
              setEmptying(null);
            } catch (err) {
              notify('error', err instanceof ApiError ? err.message : 'The prices were not deleted. Try again.');
            }
          }}
        />
      )}
      {editing && (
        <EditRule
          rule={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            notify('success', 'Price rule saved');
            changed();
          }}
        />
      )}
      {leaving && (
        <ConfirmDialog
          title={`Delete “${ruleName(leaving.rule_type)}”?`}
          text={`It applies to: ${forWhom(leaving)}. Quotes already made keep their prices.`}
          action="Delete rule"
          onClose={() => setLeaving(null)}
          onConfirm={async () => {
            try {
              await apiFetch(`/v1/price-rules/${leaving.id}`, { method: 'DELETE' });
              notify('success', 'Price rule deleted');
              changed();
              setLeaving(null);
            } catch (err) {
              notify('error', err instanceof ApiError ? err.message : 'The rule was not deleted. Try again.');
            }
          }}
        />
      )}
      <Modal
        open={open === 'file'}
        onClose={() => setOpen(null)}
        title="Contract prices"
        subtitle="One row for each customer and item. Leave the customer empty for a price everyone gets. A file replaces the whole earlier price list of each customer in it, so include every price that still applies."
        maxWidthClass="max-w-3xl"
      >
        <ListImport
          kind="prices"
          what={['price', 'prices']}
          onDone={() => {
            setOpen(null);
            changed();
          }}
        />
      </Modal>
    </div>
  );
}
