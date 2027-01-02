import React, { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidthClass?: string;
  children: React.ReactNode;
}

/**
 * Accessible native <dialog> modal with light dismiss, Esc handling,
 * scroll-lock containment, and automatic focus restoration.
 */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  maxWidthClass = 'max-w-lg',
  children,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      // Opening puts the focus on the first button, which is the one that closes. Typing is what most come for.
      const wanted = dialog.contains(document.activeElement) ? (document.activeElement as HTMLElement) : dialog.querySelector<HTMLElement>('[data-focus]');
      dialog.showModal();
      wanted?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onPointerDown={(e) => {
        const dialog = ref.current;
        if (!dialog) return;
        const r = dialog.getBoundingClientRect();
        const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        if (outside) dialog.dataset.pressOutside = '1';
        else delete dialog.dataset.pressOutside;
      }}
      onPointerUp={(e) => {
        const dialog = ref.current;
        if (!dialog || dialog.dataset.pressOutside !== '1') return;
        delete dialog.dataset.pressOutside;
        const r = dialog.getBoundingClientRect();
        const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        if (outside) onClose();
      }}
      className={`m-auto w-[calc(100%-2rem)] ${maxWidthClass} rounded-2xl bg-white p-0 text-slate-900 shadow-2xl`}
    >
      <div className="flex items-start justify-between px-5 pt-5">
        <div>
          <h2 id={titleId} className="text-lg font-semibold text-slate-900">
            {title}
          </h2>
          {subtitle && <p className="mt-0.5 text-sm text-slate-600">{subtitle}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close dialog"
          className="rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="p-5">{children}</div>
    </dialog>
  );
}

/** Why it was not saved, inside the dialog that is still open. */
export function Problem({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  return (
    <p role="alert" className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
      {text}
    </p>
  );
}

/** Asks before something that cannot be taken back. */
export function ConfirmDialog({ title, text, action, onConfirm, onClose }: { title: string; text?: React.ReactNode; action: string; onConfirm: () => unknown; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} title={title} maxWidthClass="max-w-md">
      {text && <div className="text-sm text-slate-700">{text}</div>}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          autoFocus
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void Promise.resolve(onConfirm()).finally(() => setBusy(false));
          }}
        >
          {action}
        </button>
      </div>
    </Modal>
  );
}
