import React, { useEffect, useRef, useState } from 'react';

/** A value that turns into a text box when clicked. Enter or leaving saves, Escape puts it back. */
export function EditableCell({
  label,
  display,
  value,
  disabled,
  editing: forced,
  onCommit,
  onDone,
}: {
  label: string;
  display: React.ReactNode;
  value: string;
  disabled: boolean;
  /** Opens the box from outside, for the keyboard shortcuts. */
  editing?: boolean;
  onCommit: (value: string) => void;
  onDone?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const closed = useRef(true);

  const open = () => {
    closed.current = false;
    setDraft(value);
  };
  useEffect(() => {
    if (forced && !disabled) open();
  }, [forced]);

  const close = (save: boolean) => {
    if (closed.current) return;
    closed.current = true;
    const next = draft?.trim() ?? '';
    setDraft(null);
    onDone?.();
    if (save && next && next !== value) onCommit(next);
  };

  if (disabled) return <span className="tabular-nums">{display}</span>;
  if (draft === null) {
    return (
      <button
        type="button"
        aria-label={`${label}, edit`}
        onClick={(e) => {
          e.stopPropagation();
          open();
        }}
        className="-mx-1.5 min-h-6 rounded-md px-1.5 text-right tabular-nums decoration-slate-400 decoration-dotted underline-offset-4 hover:bg-blue-50 hover:underline"
      >
        {display}
      </button>
    );
  }
  return (
    <input
      autoFocus
      aria-label={label}
      value={draft}
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') close(true);
        if (e.key === 'Escape') close(false);
      }}
      onBlur={() => close(true)}
      className="w-24 rounded-md border border-blue-600 bg-white px-1.5 text-right tabular-nums"
    />
  );
}
