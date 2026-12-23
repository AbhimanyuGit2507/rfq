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
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs shadow-lg backdrop-blur ${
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
  NEW_RFQ: { label: 'New RFQ', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  PURCHASE_ORDER: { label: 'Inbound PO', tone: 'bg-indigo-50 text-indigo-700 ring-indigo-200' },
  QUOTE_REVISION: { label: 'Revision', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  ORDER_STATUS: { label: 'Order Status', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  VENDOR_REPLY: { label: 'Vendor Reply', tone: 'bg-teal-50 text-teal-700 ring-teal-200' },
  NOISE: { label: 'Noise', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  draft: { label: 'Draft', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  drafted: { label: 'Drafted', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  awaiting_approval: { label: 'Needs Approval', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  approved: { label: 'Approved', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  sent: { label: 'Sent', tone: 'bg-indigo-50 text-indigo-700 ring-indigo-200' },
  won: { label: 'Won', tone: 'bg-emerald-100 text-emerald-800 ring-emerald-300' },
  lost: { label: 'Lost', tone: 'bg-slate-200 text-slate-700 ring-slate-300' },
  pending_review: { label: 'Pending Review', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  written: { label: 'Written to ERP', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  scheduled: { label: 'Scheduled', tone: 'bg-slate-100 text-slate-700 ring-slate-200' },
  skipped: { label: 'Skipped', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  cancelled: { label: 'Cancelled', tone: 'bg-slate-100 text-slate-500 ring-slate-200' },
  replied: { label: 'Quoted', tone: 'bg-blue-50 text-blue-700 ring-blue-200' },
  applied: { label: 'Applied', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  active: { label: 'Active', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  accepted: { label: 'Accepted', tone: 'bg-emerald-100 text-emerald-800 ring-emerald-300' },
  commented: { label: 'Commented', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
  failed: { label: 'Failed', tone: 'bg-red-50 text-red-700 ring-red-200' },
  SUCCESS: { label: 'Synced', tone: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  FAILED: { label: 'Failed', tone: 'bg-red-50 text-red-700 ring-red-200' },
  NEEDS_REVIEW: { label: 'Needs Review', tone: 'bg-amber-50 text-amber-800 ring-amber-200' },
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
    <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200/80 bg-white px-6 py-4">
      <div>
        <h1 className="text-base font-semibold tracking-tight text-slate-900">{title}</h1>
        {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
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
  const accent =
    tone === 'accent'
      ? 'border-l-2 border-l-blue-600'
      : tone === 'warning'
        ? 'border-l-2 border-l-amber-500'
        : tone === 'success'
          ? 'border-l-2 border-l-emerald-500'
          : '';
  return (
    <div className={`rounded-xl border border-slate-200/90 bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.03)] ${accent}`}>
      <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">{label}</div>
      <div className="mt-1.5 text-xl font-semibold tracking-tight text-slate-900 tabular-nums">{value}</div>
      {hint && <div className="mt-1 text-[11px] text-slate-500">{hint}</div>}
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
    <section
      className={`rounded-xl border border-slate-200/90 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)] ${className}`}
    >
      {(title || action) && (
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div>
            {title && <h2 className="text-xs font-semibold text-slate-900">{title}</h2>}
            {subtitle && <p className="text-[11px] text-slate-500">{subtitle}</p>}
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
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-white/60 px-6 py-10 text-center">
      {Icon && (
        <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-400">
          <Icon className="h-5 w-5" />
        </div>
      )}
      <div className="text-xs font-semibold text-slate-800">{title}</div>
      {description && <p className="mt-1 max-w-sm text-xs text-slate-500">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

