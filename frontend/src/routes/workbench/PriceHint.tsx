import React from 'react';
import { formatUnitPrice } from '../../lib/format';

export interface PriceMemory {
  lineId: string;
  last: { unitPrice: string; sentAt: string; quoteNumber: string | null; won: boolean } | null;
  peers: { unitPrice: string; customers: number } | null;
  suggest: string | null;
}

const shortDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/** What this buyer was quoted before, and a nudge when this price is under what others pay. */
export function PriceHint({ memory, frozen, onUse }: { memory: PriceMemory | undefined; frozen: boolean; onUse: (price: string) => void }) {
  if (!memory?.last && !memory?.suggest) return null;
  return (
    <div className="mt-0.5 text-xs">
      {memory.last && (
        <div className="text-slate-500" title={memory.last.quoteNumber ? `Quote ${memory.last.quoteNumber}` : undefined}>
          {memory.last.won ? 'Accepted' : 'Quoted'} {formatUnitPrice(memory.last.unitPrice)}, {shortDay(memory.last.sentAt)}
        </div>
      )}
      {memory.suggest && (
        <div className="text-amber-700">
          {memory.peers!.customers} others: {formatUnitPrice(memory.suggest)}
          {!frozen && (
            <button
              type="button"
              className="ml-1.5 min-h-6 font-semibold underline"
              aria-label={`Use ${formatUnitPrice(memory.suggest)}`}
              onClick={(e) => {
                e.stopPropagation();
                onUse(memory.suggest!);
              }}
            >
              Use
            </button>
          )}
        </div>
      )}
    </div>
  );
}
