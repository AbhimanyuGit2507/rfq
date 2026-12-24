import React from 'react';

const HEX = 'M12 2 20.66 7v10L12 22 3.34 17V7z';

export type LineState = 'settled' | 'open' | 'manager';

const LABEL: Record<LineState, string> = {
  settled: 'Settled',
  open: 'Needs an answer',
  manager: 'Needs a manager',
};

/** A bolt head from above: solid once the line is settled, an empty hole while it is not. */
export function HexMark({ state, className = 'h-4 w-4', label = LABEL[state] }: { state: LineState; className?: string; label?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 ${className}`} role="img" aria-label={label}>
      {state === 'open' ? (
        <path d={HEX} fill="var(--color-amber-300)" stroke="var(--color-slate-900)" strokeWidth="2.5" strokeLinejoin="round" />
      ) : (
        <path d={HEX} fill={state === 'manager' ? 'var(--color-red-600)' : 'var(--color-emerald-600)'} />
      )}
      {state === 'open' ? (
        <circle cx="12" cy="12" r="4.2" fill="white" stroke="var(--color-slate-900)" strokeWidth="2.5" />
      ) : (
        <circle cx="12" cy="12" r="6.4" fill="none" stroke="white" strokeOpacity="0.7" strokeWidth="1.4" />
      )}
    </svg>
  );
}

/**
 * The product mark: a hex head with the three radial lines stamped on a grade 5 bolt.
 * On the blue menu it is reversed, like a scribed line showing bright metal.
 */
export function Logo({ className = 'h-7 w-7', reversed = false }: { className?: string; reversed?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 ${className}`} aria-hidden="true">
      <path d={HEX} fill={reversed ? 'white' : 'var(--color-blue-600)'} stroke={reversed ? 'white' : 'var(--color-blue-600)'} strokeWidth="1.6" strokeLinejoin="round" />
      <g stroke={reversed ? 'var(--color-blue-900)' : 'white'} strokeWidth="2.1" strokeLinecap="round">
        <path d="M12 5.6v4M6.5 15.2l3.4-2M17.5 15.2l-3.4-2" />
      </g>
    </svg>
  );
}
