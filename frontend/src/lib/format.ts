import { inCurrency } from '@cd/contracts';

let usual = 'USD';
/** The workspace's currency, for amounts that do not say theirs. */
export const setUsualCurrency = (code: string | undefined): void => {
  usual = code ?? 'USD';
};
export const usualCurrency = (): string => usual;
/** A sentence written with dollar signs, in the workspace's currency. */
export const inUsualCurrency = (text: string): string => inCurrency(text, usual);
/** "$", "CA$" or "€": what stands before an amount in the workspace's currency. */
export const usualSign = (): string => formatMoney(0).replace(/[\d.,\s]/g, '');

const formats = new Map<string, Intl.NumberFormat>();
/** Making one takes longer than using it, and a long quote uses thousands. */
function moneyFormat(currency: string, decimals: number): Intl.NumberFormat {
  const key = `${currency} ${decimals}`;
  const made = formats.get(key) ?? new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: decimals });
  formats.set(key, made);
  return made;
}
const quantities = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });

/**
 * Safe decimal-string formatting helpers (§24.2).
 * Client NEVER computes or rounds money in arithmetic; formats server-provided strings only.
 */
export function formatMoney(val: string | number | null | undefined, currency = usual): string {
  if (val === null || val === undefined || val === '') return '—';
  const str = String(val);
  const num = Number(str);
  if (!Number.isFinite(num)) return str;
  return moneyFormat(currency, 2).format(num);
}

/** A price per unit, in full: fasteners sell for fractions of a cent, and $0.04 is not $0.0375. */
export function formatUnitPrice(val: string | null | undefined, currency = usual): string {
  if (val === null || val === undefined || val === '') return '—';
  const num = Number(val);
  if (!Number.isFinite(num)) return val;
  return moneyFormat(currency, 6).format(num);
}

export function formatQty(val: string | number | null | undefined): string {
  if (val === null || val === undefined || val === '') return '—';
  const n = Number(val);
  return Number.isFinite(n) ? quantities.format(n) : String(val);
}

export function formatPct(marginDecimal: string | number | null | undefined): string {
  if (marginDecimal === null || marginDecimal === undefined || marginDecimal === '') return '—';
  const n = Number(marginDecimal);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(1)}%`;
}

/** Dec 24, 2026. A date without a time is that day everywhere. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T12:00:00` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Dec 24, 2026, 3:05 PM */
export const formatDateTime = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export function formatRelativeAge(isoDate: string): string {
  const diffMs = Date.now() - Date.parse(isoDate);
  const mins = Math.max(1, Math.floor(diffMs / 60_000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}


/** The customer's number as people know it. For Odoo the stored id also says which database it is from. */
export const customerNumber = (erpCustomerId: string): string =>
  // Added here by a rep: the ERP has no number for it yet.
  erpCustomerId.startsWith('NEW-') ? 'not in your ERP yet' : erpCustomerId.replace(/^odoo:[0-9a-f]+:/, '');

/** 4 min, 2.5 hours, 3 days: a length of time in the unit people would say it in. */
export function formatMinutes(mins: number): string {
  if (mins < 1) return 'Under a minute';
  if (mins < 90) return `${Math.round(mins)} min`;
  if (mins < 48 * 60) return `${Number((mins / 60).toFixed(1))} hours`;
  return `${Math.round(mins / 1440)} days`;
}

/** "3, 7 and 14 business days after the quote is sent" */
export const daysText = (days: number[]) =>
  `${new Intl.ListFormat('en-US').format(days.map(String))} business ${days.length === 1 && days[0] === 1 ? 'day' : 'days'} after the quote is sent`;

/** Up to five days written with commas or spaces, or null when it is something else. Nothing written is no days. */
export function readDays(text: string): number[] | null {
  const parts = text.split(/[\s,;]+|\band\b/).filter(Boolean);
  const days = [...new Set(parts.map(Number))].sort((a, b) => a - b);
  return days.length <= 5 && days.every((d) => Number.isInteger(d) && d >= 1 && d <= 90) ? days : null;
}
