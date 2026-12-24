import React, { createContext, useCallback, useContext, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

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

  const notify = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-1).filter((t) => t.kind === 'error'), { id, kind, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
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
      </div>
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
  invited: { label: 'No password yet', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  disabled: { label: 'Blocked', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  success: { label: 'Done', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  running: { label: 'Running', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  active: { label: 'Active', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  accepted: { label: 'Accepted', tone: 'bg-emerald-100 text-emerald-800 ring-emerald-300' },
  commented: { label: 'Commented', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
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
    <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${meta.tone}`}>
      {meta.label}
    </span>
  );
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
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 px-6 pb-4 pt-6">
      <div>
        <h1 className="text-xl font-semibold leading-tight text-slate-900">{title}</h1>
        {subtitle && <p className="mt-1 max-w-2xl text-sm text-slate-600">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function StatCard({
  label,
  value,
  hint,
  tone = 'default',
}: {
  label: string;
  value: React.ReactNode;
  hint?: string;
  tone?: 'default' | 'accent' | 'warning' | 'success';
}) {
  return (
    <div className={`rounded-xl p-4 ${tone === 'warning' ? 'bg-amber-100' : 'bg-white'}`}>
      <div className="text-xs text-slate-600">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-900 tabular-nums">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export function SectionCard({
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-xl border border-slate-200 bg-white ${className}`}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-4 px-4 pt-4">
          <div>
            {title && <h2 className="font-semibold text-slate-900">{title}</h2>}
            {subtitle && <p className="text-xs text-slate-600">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      <div className="p-4">{children}</div>
    </section>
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
    <div className="flex flex-col items-center justify-center rounded-xl bg-white px-6 py-14 text-center">
      {Icon && (
        <Icon className="mb-3 h-6 w-6 text-slate-400" />
      )}
      <div className="text-base font-semibold text-slate-900">{title}</div>
      {description && <p className="mt-1 max-w-md text-sm text-slate-600">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

