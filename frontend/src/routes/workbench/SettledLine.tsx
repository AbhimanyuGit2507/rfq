import React, { useEffect, useRef } from 'react';
import { sayValue } from '@cd/vertical-packs/rules';
import { HexMark } from '../../components/HexMark';
import { formatMoney, formatPct, formatQty, formatUnitPrice } from '../../lib/format';
import { EditableCell } from './EditableCell';
import { PriceHint, type PriceMemory } from './PriceHint';
import type { LineActions } from './OpenLine';
import { EVIDENCE_WORD, lineState, priceSource, type QuoteIssue, type QuoteLine } from './types';

export const SETTLED_COLUMNS = 'grid-cols-[1.25rem_minmax(0,1fr)_auto] sm:grid-cols-[1.25rem_minmax(0,1fr)_5.5rem_6rem_6rem_4.5rem]';

/** A line with its item and price. Opening it shows why that item was chosen. */
export const SettledLine = React.memo(function SettledLine({
  line,
  issues,
  selected,
  editing,
  frozen,
  onSelect,
  onEditDone,
  actions,
  memory,
  currency,
  decided,
}: {
  line: QuoteLine;
  issues: QuoteIssue[];
  selected: boolean;
  editing: 'qty' | 'price' | null;
  frozen: boolean;
  onSelect: (lineId: string) => void;
  onEditDone: () => void;
  actions: LineActions;
  memory?: PriceMemory;
  currency?: string;
  /** The quote is approved or sent: a manager has looked at it, where one had to. */
  decided: boolean;
}) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const asked = line.requested_uom && line.requested_uom.toUpperCase() !== line.uom.toUpperCase();
  // Stock is kept in the item's own unit; said here in the unit the line is sold in.
  const perUnit = Number(line.base_qty) / Number(line.qty) || 1;
  const stock = line.stock_available === null ? null : Math.floor(Number(line.stock_available) / perUnit);
  const notes = issues.filter((i) => i.severity !== 'info');

  return (
    <li ref={ref} className={`bg-white [content-visibility:auto] [contain-intrinsic-size:auto_4rem] ${selected ? 'relative z-10 rounded-lg ring-2 ring-blue-600' : ''}`}>
      <div onClick={() => onSelect(line.id)} className={`grid ${SETTLED_COLUMNS} cursor-pointer items-start gap-x-3 px-4 py-2.5 text-sm`}>
        <HexMark state={lineState(issues)} className="mt-0.5 h-5 w-5" />
        {/* The row handles the click, so this button must not handle it a second time. */}
        <button type="button" aria-expanded={selected} className="min-w-0 text-left">
          <span className="block truncate font-semibold">{line.sku_snapshot ?? line.description_snapshot}</span>
          <span className="block truncate text-xs text-slate-600">{line.raw_buyer_text ?? line.description_snapshot}</span>
        </button>
        <div className="col-start-3 text-right sm:col-start-auto">
          <EditableCell
            label={`Quantity for line ${line.line_no}`}
            display={`${formatQty(line.qty)} ${line.uom.toUpperCase()}`}
            value={`${formatQty(line.requested_qty ?? line.qty)} ${(line.requested_uom ?? line.uom).toUpperCase()}`}
            disabled={frozen}
            editing={editing === 'qty'}
            onDone={onEditDone}
            onCommit={(v) => actions.editQty(line, v)}
          />
          {asked && (
            <div className="text-xs text-slate-500">
              from {formatQty(line.requested_qty)} {line.requested_uom!.toUpperCase()}
            </div>
          )}
          {stock !== null && (
            <div className={`text-xs ${stock < Number(line.qty) ? 'text-amber-700' : 'text-slate-500'}`}>{formatQty(String(stock))} in stock</div>
          )}
        </div>
        <div className="col-start-2 sm:col-start-auto sm:text-right">
          <EditableCell
            label={`Unit price for line ${line.line_no}`}
            display={formatUnitPrice(line.unit_price, currency)}
            value={formatUnitPrice(line.unit_price).replace(/[^\d.]/g, '')}
            disabled={frozen}
            editing={editing === 'price'}
            onDone={onEditDone}
            onCommit={(v) => actions.editPrice(line, v)}
          />
          <PriceHint memory={memory} frozen={frozen} onUse={(price) => actions.editPrice(line, price)} />
        </div>
        <div className="text-right font-semibold tabular-nums">{formatMoney(line.extended_price, currency)}</div>
        <div className="hidden text-right text-slate-600 tabular-nums sm:block">{Number(line.margin) < 0 ? 'Below cost' : formatPct(line.margin)}</div>
      </div>

      {notes.length > 0 && (
        <ul className="px-4 pb-2.5 pl-12 text-sm">
          {notes.map((i) => (
            <li key={i.id} className={i.severity === 'critical' ? 'font-medium text-red-700' : 'text-amber-700'}>
              {i.message}
              {i.severity === 'critical' && !decided && `${i.message.endsWith('.') ? '' : '.'} A manager has to approve this.`}
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <div className="grid gap-x-8 gap-y-4 border-t border-slate-200 px-4 py-4 pl-12 text-sm md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <div>
            <h4 className="mb-1.5 font-semibold">{line.match_reason ?? 'Added by hand'}</h4>
            {(line.match_evidence?.length ?? 0) > 0 && (
              <table className="w-full text-xs">
                <thead className="text-left text-slate-500">
                  <tr>
                    <th className="py-1 pr-3 font-normal" />
                    <th className="py-1 pr-3 font-normal">Buyer asked</th>
                    <th className="py-1 pr-3 font-normal">Item is</th>
                    <th className="py-1 font-normal" />
                  </tr>
                </thead>
                <tbody>
                  {line.match_evidence!.map((e, i) => (
                    <tr key={i} className="border-t border-slate-100">
                      <td className="py-1 pr-3 text-slate-500">{sayValue(e.attribute)}</td>
                      <td className="py-1 pr-3">{sayValue(e.requested) || '—'}</td>
                      <td className="py-1 pr-3">{sayValue(e.item) || '—'}</td>
                      <td
                        className={`py-1 text-right ${
                          e.state === 'match' ? 'text-emerald-700' : e.state === 'conflict' ? 'font-semibold text-red-700' : 'text-slate-500'
                        }`}
                      >
                        {e.state === 'match' && e.attribute === 'wording' && e.requested !== e.item ? 'Read as the same' : EVIDENCE_WORD[e.state]}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
              <dt className="text-slate-500">Item</dt>
              <dd>{line.description_snapshot}</dd>
              <dt className="text-slate-500">Price</dt>
              <dd>
                {formatUnitPrice(line.unit_price, currency)}, {priceSource(line.price_source)}
              </dd>
              <dt className="text-slate-500">In stock</dt>
              <dd>{stock === null ? 'Not known' : `${formatQty(String(stock))} ${line.uom.toUpperCase()}`}</dd>
              {line.lead_time_days !== null && line.lead_time_days > 0 && (
                <>
                  <dt className="text-slate-500">Lead time</dt>
                  <dd>{line.lead_time_days === 1 ? '1 day' : `${line.lead_time_days} days`}</dd>
                </>
              )}
              {line.differs && (
                <>
                  <dt className="text-slate-500">Buyer sees</dt>
                  <dd>{line.differs}</dd>
                </>
              )}
              {line.note && (
                <>
                  <dt className="text-slate-500">Note</dt>
                  <dd className="whitespace-pre-line">{line.note}</dd>
                </>
              )}
            </dl>
            {!frozen && (
              <div className="-ml-3 mt-2 flex flex-wrap">
                <button type="button" className="btn btn-quiet" onClick={() => actions.search(line.id)}>
                  Change item
                </button>
                {!line.catalog_item_id && (
                  <button type="button" className="btn btn-quiet" onClick={() => actions.setPrice(line)}>
                    Edit description and price
                  </button>
                )}
                {line.catalog_item_id && (
                  <button type="button" className="btn btn-quiet" onClick={() => actions.substitutes(line)}>
                    See substitutes
                  </button>
                )}
                <button type="button" className="btn btn-quiet" onClick={() => actions.note(line)}>
                  {line.note || line.lead_time_days ? 'Edit note and lead time' : 'Add a note or lead time'}
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => actions.sendToSuppliers(line.id)}>
                  Request supplier price
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => actions.remove(line.id)}>
                  Remove line
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
});
