/**
 * Safe decimal-string formatting helpers (§24.2).
 * Client NEVER computes or rounds money in arithmetic; formats server-provided strings only.
 */
export function formatMoney(val: string | number | null | undefined, currency = 'USD'): string {
  if (val === null || val === undefined || val === '') return '—';
  const str = String(val);
  const num = Number(str);
  if (!Number.isFinite(num)) return str;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

/** A price per unit, in full: fasteners sell for fractions of a cent, and $0.04 is not $0.0375. */
export function formatUnitPrice(val: string | null | undefined, currency = 'USD'): string {
  if (val === null || val === undefined || val === '') return '—';
  const num = Number(val);
  if (!Number.isFinite(num)) return val;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(num);
}

export function formatQty(val: string | number | null | undefined): string {
  if (val === null || val === undefined || val === '') return '—';
  const s = String(val);
  if (s.includes('.')) {
    return s.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  }
  return s;
}

export function formatPct(marginDecimal: string | number | null | undefined): string {
  if (marginDecimal === null || marginDecimal === undefined || marginDecimal === '') return '—';
  const n = Number(marginDecimal);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(1)}%`;
}

export function formatRelativeAge(isoDate: string): string {
  const diffMs = Date.now() - Date.parse(isoDate);
  const mins = Math.max(1, Math.floor(diffMs / 60_000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}


/** The customer's number as people know it. For Odoo the stored id also says which database it is from. */
export const customerNumber = (erpCustomerId: string): string => erpCustomerId.replace(/^odoo:[0-9a-f]+:/, '');
