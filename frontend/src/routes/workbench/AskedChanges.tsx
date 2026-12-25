import { Link } from 'react-router-dom';
import { HexMark } from '../../components/HexMark';
import { formatQty } from '../../lib/format';
import type { BuyerChange } from './types';

const quantity = (qty: string | null, uom: string | null) => (qty ? [formatQty(qty), uom?.toUpperCase()].filter(Boolean).join(' ') : null);

/** The unit stays as it was unless the buyer wrote another one. */
const wanted = (c: BuyerChange) => quantity(c.qty, c.uom ?? c.from?.split(' ')[1] ?? null);

function what(c: BuyerChange): string {
  if (c.action === 'remove') return `Take off line ${c.lineNo}`;
  if (c.action === 'add') return wanted(c) ? `Add ${wanted(c)}` : 'Add, with no quantity given';
  const [was, unit] = c.from?.split(' ') ?? [];
  return `Line ${c.lineNo}: ${quantity(was ?? null, unit ?? null)} becomes ${wanted(c)}`;
}

/** The buyer answered a quote. Nothing in it changes until a rep says so. */
export function AskedChanges({
  changes,
  unclear,
  about,
  busy,
  canEdit,
  onApply,
  onSeparate,
  onDone,
}: {
  changes: BuyerChange[];
  unclear: string[];
  about: { quotationId: string; quoteNumber: string; rfqId: string | null };
  busy: boolean;
  canEdit: boolean;
  onApply: () => void;
  onSeparate: () => void;
  onDone: () => void;
}) {
  const quoteLink = about.rfqId ? `/rfq/${about.rfqId}` : `/quote/${about.quotationId}/preview`;
  return (
    <section aria-labelledby="asked-heading" className="rounded-2xl bg-amber-200 p-2">
      <h2 id="asked-heading" className="px-2 pb-2 pt-1 text-lg font-semibold">
        {changes.length > 0 ? `The buyer wants changes to quote ${about.quoteNumber}` : `The buyer answered quote ${about.quoteNumber}`}
      </h2>
      <div className="rounded-xl bg-white px-4 py-4">
        {changes.length > 0 && (
          <ul className="mb-4 space-y-3">
            {changes.map((c) => (
              <li key={`${c.lineNo} ${c.text}`} className="flex items-start gap-3">
                <HexMark state="open" className="mt-0.5 h-5 w-5 shrink-0" />
                <div className="min-w-0">
                  <p className="font-semibold tabular-nums">{what(c)}</p>
                  <p className="text-sm">{c.item}</p>
                  <p className="text-sm text-slate-600">They wrote “{c.text}”</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {unclear.length > 0 && (
          <div className="mb-4 text-sm">
            <p className="font-semibold">Not clear enough to change by itself</p>
            <ul>
              {unclear.map((t) => (
                <li key={t}>“{t}”</li>
              ))}
            </ul>
          </div>
        )}
        {changes.length === 0 && unclear.length === 0 && (
          <p className="mb-4 text-slate-600">We found no change to the items in it. {canEdit && 'Read the email and answer the buyer.'}</p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {!canEdit ? null : changes.length > 0 ? (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={onApply}>
              Make {changes.length === 1 ? 'this change' : `these ${changes.length} changes`}
            </button>
          ) : (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={onDone}>
              Done with this email
            </button>
          )}
          <Link to={quoteLink} className="btn">
            Open the quote
          </Link>
          {canEdit && (
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={onSeparate}>
              Quote it separately
            </button>
          )}
        </div>
        {canEdit && changes.length > 0 && (
          <p className="mt-3 text-sm text-slate-600">You check and approve the quote again before it goes out. The version the buyer has stays on file.</p>
        )}
      </div>
    </section>
  );
}
