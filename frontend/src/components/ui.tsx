import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ApiError } from '../api/client';
import { AlertCircle, CheckCircle2, Info, Search, X } from 'lucide-react';
import type { List } from '../lib/list';

interface ToastItem {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
}

interface ToastContextValue {
  notify: (kind: ToastItem['kind'], message: string) => void;
}

const ToastContext = createContext<ToastContextValue>({ notify: () => {} });

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // Whatever is outside an open dialog is behind it, and cannot be clicked or read out. So the message goes into it.
  const [host, setHost] = useState<Element>(document.body);
  useEffect(() => {
    const onClose = () => setHost(document.body);
    document.addEventListener('close', onClose, true);
    return () => document.removeEventListener('close', onClose, true);
  }, []);

  const notify = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setHost([...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body);
    setToasts((prev) => (kind === 'success' ? [] : prev.filter((t) => t.kind === 'error' && t.message !== message).slice(-1)).concat({ id, kind, message }));
    // What went wrong stays until it is closed, or until something works.
    if (kind !== 'error') setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000);
  }, []);

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
      {createPortal(
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-24 left-1/2 z-50 flex w-96 max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col gap-2"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg ${
              t.kind === 'error'
                ? 'border-red-200 bg-red-50/95 text-red-900'
                : t.kind === 'success'
                  ? 'border-emerald-200 bg-emerald-50/95 text-emerald-900'
                  : 'border-slate-200 bg-white/95 text-slate-900'
            }`}
          >
            {t.kind === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
            ) : t.kind === 'success' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
            )}
            <span className="flex-1 leading-relaxed font-medium">{t.message}</span>
            <button
              type="button"
              onClick={() => setToasts((p) => p.filter((x) => x.id !== t.id))}
              aria-label="Dismiss"
              className="text-slate-400 hover:text-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>,
      host.isConnected ? host : document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

const STATUS_META: Record<string, { label: string; tone: string }> = {
  NEW_RFQ: { label: 'Quote request', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  PURCHASE_ORDER: { label: 'Purchase order', tone: 'bg-indigo-50 text-indigo-700 ring-indigo-200' },
  QUOTE_REVISION: { label: 'Revision', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  ORDER_STATUS: { label: 'Order status', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  VENDOR_REPLY: { label: 'Supplier reply', tone: 'bg-teal-50 text-teal-700 ring-teal-200' },
  NOISE: { label: 'Not a request', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  received: { label: 'Reading', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  parsing: { label: 'Reading', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  extracted: { label: 'Reading', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  matched: { label: 'Reading', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  needs_attention: { label: 'To review', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  needs_buyer: { label: 'Awaiting buyer', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  closed: { label: 'Closed', tone: 'bg-slate-200 text-slate-700 ring-slate-300' },
  draft: { label: 'Draft', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  in_review: { label: 'In review', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  drafted: { label: 'Drafted', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  awaiting_approval: { label: 'With manager', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  approved: { label: 'Approved', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  sent: { label: 'Sent', tone: 'bg-indigo-50 text-indigo-700 ring-indigo-200' },
  won: { label: 'Won', tone: 'bg-emerald-100 text-emerald-800 ring-emerald-300' },
  lost: { label: 'Lost', tone: 'bg-slate-200 text-slate-700 ring-slate-300' },
  pending_review: { label: 'To review', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  written: { label: 'In ERP', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  scheduled: { label: 'Scheduled', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  skipped: { label: 'Skipped', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  cancelled: { label: 'Cancelled', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  replied: { label: 'Quoted', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  applied: { label: 'Applied', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  invited: { label: 'Invited', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  disabled: { label: 'Blocked', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  success: { label: 'Done', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  running: { label: 'Running', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  active: { label: 'Active', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  accepted: { label: 'Accepted', tone: 'bg-emerald-100 text-emerald-800 ring-emerald-300' },
  commented: { label: 'Commented', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  used: { label: 'Used in the quote', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  no_mail_yet: { label: 'No email yet', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  needs_redirect_fix: { label: 'Copies arrive as forwards', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  failed: { label: 'Failed', tone: 'bg-red-50 text-red-700 ring-red-200' },
  SUCCESS: { label: 'Synced', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  FAILED: { label: 'Failed', tone: 'bg-red-50 text-red-700 ring-red-200' },
  NEEDS_REVIEW: { label: 'To review', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
};

export function StatusBadge({ value }: { value: string | null | undefined }) {
  const key = value ?? 'unknown';
  const meta = STATUS_META[key] ?? {
    label: key.replace(/_/g, ' '),
    tone: 'bg-slate-100 text-slate-700 ring-slate-200',
  };
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${meta.tone}`}>
      {meta.label}
    </span>
  );
}

/** The name of the page in the browser's tab, its history and its bookmarks. */
export function usePageTitle(title: string | null | undefined): void {
  useEffect(() => {
    document.title = title ? `${title} | Counterdesk` : 'Counterdesk';
  }, [title]);
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  usePageTitle(title);
  return (
    <div className="flex max-w-7xl flex-wrap items-end justify-between gap-4 px-4 pb-5 pt-6 sm:px-8 sm:pt-8">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold leading-tight text-slate-900">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-slate-600">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 max-sm:w-full">{actions}</div>}
    </div>
  );
}

export function SectionCard({
  id,
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  /** So that a link can lead to this section. */
  id?: string;
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section id={id} className={`scroll-mt-4 rounded-xl border border-slate-200 bg-white ${className}`}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-4 px-5 pt-4">
          <div>
            {title && <h2 className="font-semibold text-slate-900">{title}</h2>}
            {subtitle && <p className="text-xs text-slate-600">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      <div className="px-5 pb-5 pt-3">{children}</div>
    </section>
  );
}

/** Settings most companies never touch, one click away. */
export function More({ label = 'More options', children }: { label?: string; children: React.ReactNode }) {
  return (
    <details className="group">
      <summary className="link w-fit cursor-pointer">{label}</summary>
      <div className="mt-3 space-y-3">{children}</div>
    </details>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-14 text-center">
      {Icon && (
        <span className="mb-4 grid h-12 w-12 place-items-center rounded-2xl bg-blue-50 text-blue-600">
          <Icon className="h-6 w-6" />
        </span>
      )}
      <div className="text-base font-semibold text-slate-900">{title}</div>
      {description && <p className="mt-1 max-w-md text-sm text-slate-600">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}


/** Which part of a list to show. On a phone the row slides sideways instead of wrapping. */
export function Tabs<T extends string>({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="border-b border-slate-200">
      <div role="tablist" aria-label={label} className="-mb-px flex gap-6 overflow-x-auto [scrollbar-width:none]">
        {items.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={value === t.id}
            onClick={() => onChange(t.id)}
            className={`shrink-0 border-b-2 px-0.5 pb-2.5 -outline-offset-2 ${
              value === t.id ? 'border-blue-600 font-semibold text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** A table on a sheet. It can be scrolled with the keyboard when it is wider than the screen. */
export function DataTable({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div tabIndex={0} role="region" aria-label={label} className="sheet relative overflow-x-auto">
      <table className="data">{children}</table>
    </div>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p role="status" className="sheet px-5 py-10 text-center text-slate-600">
      Loading {what}…
    </p>
  );
}

/** Nothing is known, which is not the same as nothing being there. */
export function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div role="alert" className="sheet flex flex-col items-center px-6 py-10 text-center">
      <AlertCircle className="h-6 w-6 text-red-600" aria-hidden />
      <p className="mt-2 font-semibold">{what[0]!.toUpperCase() + what.slice(1)} could not be loaded</p>
      <p className="mt-1 text-slate-600">Check your connection, then try again. Nothing has been lost.</p>
      <button type="button" className="btn mt-4" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** A record's page before there is a record: still on its way, not there, or not reachable. */
export function Unopened({ what, error, onRetry, back }: { what: string; error: unknown; onRetry: () => void; back: { to: string; label: string } }) {
  const missing = error instanceof ApiError && (error.status === 404 || error.status === 403);
  usePageTitle(missing ? 'Not found' : null);
  if (!error) return <div className="page pt-8"><Loading what={what} /></div>;
  return (
    <div className="page pt-8">
      {missing ? (
        <EmptyState
          icon={Search}
          title={`${what[0]!.toUpperCase() + what.slice(1)} was not found`}
          description="It may have been deleted, or it belongs to a colleague and you see only your own."
          action={<Link to={back.to} className="btn">{back.label}</Link>}
        />
      ) : (
        <LoadFailed what={what} onRetry={onRetry} />
      )}
    </div>
  );
}

/** The rows of a list, or why there are none, and whether it goes on. */
export function Listed<T>({ list, what, empty, children }: { list: List<T>; what: string; empty: React.ReactNode; children: (items: T[]) => React.ReactNode }) {
  if (list.failed) return <LoadFailed what={what} onRetry={list.retry} />;
  if (!list.items) return <Loading what={what} />;
  if (list.items.length === 0) return <>{empty}</>;
  return (
    <>
      {children(list.items)}
      {list.more && (
        <p className="mt-3 flex flex-wrap items-center justify-center gap-3 text-slate-600">
          {`Showing ${list.items.length} ${what}. ${list.more === 'cut' ? 'There are more than can be shown here.' : 'There are more.'}`}
          {list.more !== 'cut' && (
            <button type="button" className="btn" disabled={list.busy} onClick={list.more}>
              Show more
            </button>
          )}
        </p>
      )}
    </>
  );
}

/** How much of something is used or done. */
export function Meter({ value, label, warn = false }: { value: number; label: string; warn?: boolean }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value)}
      className={`h-2 overflow-hidden rounded-full ${warn ? 'bg-amber-100' : 'bg-blue-100'}`}
    >
      <div className={`h-full rounded-full ${warn ? 'bg-amber-500' : 'bg-blue-600'}`} style={{ width: `${Math.min(100, value)}%` }} />
    </div>
  );
}

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (text: string) => void;
}) {
  return (
    <div className="relative w-full sm:w-72">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="field py-1.5 pl-9"
      />
    </div>
  );
}
