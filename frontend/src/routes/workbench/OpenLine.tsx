import React, { useEffect, useRef } from 'react';
import { HexMark } from '../../components/HexMark';
import { EditableCell } from './EditableCell';
import { formatQty } from '../../lib/format';
import { openQuestion } from '../../lib/open-question';
import { differences, type QuoteIssue, type QuoteLine } from './types';

export interface LineActions {
  /** A substitute is for this quote only, and is not remembered as what the customer means. */
  pick: (lineId: string, catalogItemId: string, substitute?: boolean) => void;
  search: (lineId: string) => void;
  editQty: (line: QuoteLine, value: string) => void;
  editPrice: (line: QuoteLine, value: string) => void;
  remove: (lineId: string) => void;
  /** A price of the rep's own, for something without a price or that is not in the catalog. */
  setPrice: (line: QuoteLine) => void;
  note: (line: QuoteLine) => void;
  sendToSuppliers: (lineId: string) => void;
  substitutes: (line: QuoteLine) => void;
}

/** A line nobody has settled yet: what the buyer wrote, the question, and the answers to pick from. */
export const OpenLine = React.memo(function OpenLine({
  line,
  issues,
  selected,
  frozen,
  canEdit,
  onSelect,
  actions,
}: {
  line: QuoteLine;
  issues: QuoteIssue[];
  selected: boolean;
  frozen: boolean;
  canEdit: boolean;
  onSelect: (lineId: string) => void;
  actions: LineActions;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const question = openQuestion(line);
  const unmatched = !line.catalog_item_id;
  const others = issues.filter((i) => i.code !== 'UNMATCHED_LINE' && i.severity === 'critical');

  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  return (
    <li
      ref={ref}
      onClick={() => onSelect(line.id)}
      className={`rounded-xl bg-white px-4 py-4 ${selected ? 'ring-2 ring-blue-600' : ''}`}
    >
      <div className="flex items-start gap-3">
        <HexMark state="open" className="mt-0.5 h-5 w-5" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <h3 className="font-semibold">{unmatched ? question.title : (line.sku_snapshot ?? question.title)}</h3>
            <EditableCell
              label={`Quantity for line ${line.line_no}`}
              display={`${formatQty(line.requested_qty ?? line.qty)} ${(line.requested_uom ?? line.uom).toUpperCase()}`}
              value={`${formatQty(line.requested_qty ?? line.qty)} ${(line.requested_uom ?? line.uom).toUpperCase()}`}
              disabled={frozen}
              onCommit={(v) => actions.editQty(line, v)}
            />
          </div>
          <p className="text-sm text-slate-600">
            Line {line.line_no}: “{line.raw_buyer_text ?? line.description_snapshot}”
          </p>
          {question.detail && <p className="mt-1 text-sm text-slate-800">{question.detail}.</p>}
          {others.map((i) => (
            <p key={i.id} className="mt-1 text-sm font-medium text-red-700">
              {i.message}
            </p>
          ))}

          {unmatched && (line.alternatives?.length ?? 0) > 0 && (
            <ul className="mt-3 divide-y divide-slate-200 border-y border-slate-200">
              {line.alternatives!.map((alt, i) => (
                <li key={alt.catalogItemId}>
                  <button
                    type="button"
                    disabled={frozen}
                    onClick={(e) => {
                      e.stopPropagation();
                      actions.pick(line.id, alt.catalogItemId);
                    }}
                    className="group flex w-full items-center gap-3 px-1 py-2 text-left hover:bg-blue-50"
                  >
                    <kbd className="w-5 shrink-0 text-center text-xs text-slate-500">{selected && canEdit ? i + 1 : ''}</kbd>
                    <span className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
                      <span className="block min-w-0 sm:flex-1">
                        <span className="block text-sm font-semibold">{alt.sku ?? 'Item'}</span>
                        <span className="block text-xs text-slate-600 sm:truncate">{alt.name}</span>
                      </span>
                      <span className="block text-xs sm:max-w-[45%] sm:text-right">
                        {differences(alt)
                          .slice(0, 2)
                          .map((d) => (
                            <span key={d.text} className={`block ${d.conflict ? 'text-red-700' : 'font-medium text-slate-900'}`}>
                              {d.text}
                            </span>
                          ))}
                      </span>
                    </span>
                    {canEdit && <span className="shrink-0 text-sm font-semibold text-blue-700 group-hover:underline">Use</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {!frozen && (
            <div className="-ml-3 mt-2 flex flex-wrap">
              <button type="button" className="btn btn-quiet" onClick={() => actions.search(line.id)}>
                Search the catalog
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => actions.setPrice(line)}>
                {unmatched ? 'Quote without a catalog item' : 'Enter a price'}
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
    </li>
  );
});
