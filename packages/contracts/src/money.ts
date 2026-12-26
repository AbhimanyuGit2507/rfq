import type { ErpDocumentKind } from './erp.js';

/** The exception reports: what in the ERP's own records does not add up or needs following up (ADR-039). */
export const MONEY_KINDS = [
  'BILL_TWICE', 'BILL_OVER_PRICE', 'BILL_OVER_QTY', 'DELIVERED_NOT_BILLED', 'OVERDUE', 'SOLD_BELOW_COST', 'COST_UP', 'LATE_ORDER', 'DEAD_STOCK', 'CUSTOMER_QUIET',
] as const;
export type MoneyKind = (typeof MONEY_KINDS)[number];

export interface MoneyColumn {
  name: string;
  as: 'text' | 'money' | 'price' | 'number' | 'day';
}

/** What a finding rests on, ready to be shown. Only facts from the ERP and sums of them. */
export interface MoneyProof {
  title: string;
  detail: string;
  columns: MoneyColumn[];
  rows: Array<Array<string | number | null>>;
}

/** What a workspace can change about a report. */
export interface MoneyLimits {
  on: boolean;
  /** Exceptions below this many dollars are left out. */
  amount: number;
  /** The report's own limit, for example a number of days. Null for a report that has none. */
  value: number | null;
}

interface MoneyLimitField {
  amount: number;
  own?: { label: string; unit: string; standard: number; min: number; max: number };
}

const MOST_AMOUNT = 10_000_000;
/** The standard limits, and how far each can be moved. The records reach back two years. */
export const MONEY_LIMITS: Record<MoneyKind, MoneyLimitField> = {
  BILL_TWICE: { amount: 0 },
  BILL_OVER_PRICE: { amount: 1 },
  BILL_OVER_QTY: { amount: 1 },
  DELIVERED_NOT_BILLED: { amount: 1, own: { label: 'Days since the order', unit: 'days', standard: 7, min: 0, max: 180 } },
  OVERDUE: { amount: 1, own: { label: 'Days past due', unit: 'days', standard: 0, min: 0, max: 365 } },
  SOLD_BELOW_COST: { amount: 1, own: { label: 'Days to look back', unit: 'days', standard: 90, min: 7, max: 365 } },
  COST_UP: { amount: 10, own: { label: 'Cost increase', unit: '%', standard: 3, min: 1, max: 100 } },
  LATE_ORDER: { amount: 1, own: { label: 'Days past the expected date', unit: 'days', standard: 3, min: 0, max: 365 } },
  DEAD_STOCK: { amount: 100, own: { label: 'Months without sales', unit: 'months', standard: 12, min: 3, max: 24 } },
  CUSTOMER_QUIET: { amount: 0, own: { label: 'Days without an order, at least', unit: 'days', standard: 45, min: 14, max: 300 } },
};

export type StoredLimits = Partial<Record<MoneyKind, Partial<MoneyLimits>>>;

export function limitsOf(kind: MoneyKind, stored: StoredLimits): MoneyLimits {
  const { amount, own } = MONEY_LIMITS[kind];
  return { on: true, amount, value: own?.standard ?? null, ...stored[kind] };
}

/** What has to be kept. Null when everything is as it comes. */
export function whatChanged(kind: MoneyKind, limits: MoneyLimits): Partial<MoneyLimits> | null {
  const standard = limitsOf(kind, {});
  const kept = {
    ...(limits.on !== standard.on ? { on: limits.on } : {}),
    ...(limits.amount !== standard.amount ? { amount: limits.amount } : {}),
    ...(limits.value !== standard.value ? { value: limits.value } : {}),
  };
  return Object.keys(kept).length > 0 ? kept : null;
}

/** Why a report cannot work with these limits. Null when it can. */
export function limitProblem(kind: MoneyKind, limits: MoneyLimits): string | null {
  if (!(limits.amount >= 0 && limits.amount <= MOST_AMOUNT)) return 'The smallest amount has to be between $0 and $10,000,000.';
  const { own } = MONEY_LIMITS[kind];
  if (!own) return limits.value === null ? null : 'This report has only an amount to set.';
  const ok = Number.isInteger(limits.value) && limits.value! >= own.min && limits.value! <= own.max;
  return ok ? null : `${own.label} has to be a whole number from ${own.min} to ${own.max}.`;
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const some = (n: number | null, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
/** A dollar only keeps rounding out of the report, which is not worth a sentence. */
const from = (l: MoneyLimits, what = 'Totals') => (l.amount > 1 ? ` ${what} under ${usd(l.amount)} are left out.` : '');

/** By the person who looks into them. Errors in documents come before what is only worth following up. */
export const MONEY_GROUPS = ['Payables', 'Receivables', 'Pricing and margin', 'Purchasing and inventory', 'Customers'] as const;

export interface MoneyKindWords {
  group: (typeof MONEY_GROUPS)[number];
  name: string;
  /** What was compared with what, and from which limits on, so that the reader can judge it. */
  how: (limits: MoneyLimits) => string;
  /** What the amount means. Amounts of different kinds are never added up. */
  amount: string;
  next: string;
  needs: ErpDocumentKind[];
  /** The whole history has to be read before this can be judged. */
  needsAll?: boolean;
}

export const MONEY_WORDS: Record<MoneyKind, MoneyKindWords> = {
  BILL_TWICE: {
    group: 'Payables',
    name: 'Possible duplicate bills',
    how: (l) => `Bills from the same supplier with the same amount and the same bill number, including numbers typed differently.${from(l, 'Bills')}`,
    amount: 'in possible duplicates',
    next: 'Compare the two bills. Void the duplicate, or request a refund if both were paid.',
    needs: ['BILL'],
  },
  BILL_OVER_PRICE: {
    group: 'Payables',
    name: 'Bill price above PO price',
    how: (l) => `Compares the unit price on each supplier bill with the price on its purchase order.${from(l, 'Differences')}`,
    amount: 'billed above PO price',
    next: 'Request a credit from the supplier, or correct the purchase order.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  BILL_OVER_QTY: {
    group: 'Payables',
    name: 'Billed quantity above received',
    how: (l) => `Three-way match of ordered, received and billed quantities on each purchase order.${from(l, 'Differences')}`,
    amount: 'billed but not received',
    next: 'Confirm the receipt, then request a credit from the supplier.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  DELIVERED_NOT_BILLED: {
    group: 'Receivables',
    name: 'Shipped, not invoiced',
    how: (l) => `Compares shipped with invoiced quantities on sales orders more than ${some(l.value, 'day')} old.${from(l)}`,
    amount: 'not invoiced',
    next: 'Invoice the shipped quantity.',
    needs: ['SALES_ORDER'],
  },
  OVERDUE: {
    group: 'Receivables',
    name: 'Past-due invoices',
    how: (l) => `Open invoices ${l.value ? `more than ${some(l.value, 'day')} ` : ''}past their due date, by customer.${from(l)}`,
    amount: 'past due',
    next: 'Follow up with the customer.',
    needs: ['INVOICE'],
  },
  SOLD_BELOW_COST: {
    group: 'Pricing and margin',
    name: 'Sales below cost',
    how: (l) => `Compares the price on invoices from the last ${some(l.value, 'day')} with the item’s last purchase cost at the time of the sale.${from(l)}`,
    amount: 'below cost',
    next: 'Correct the customer’s price, or dismiss it if it was intended.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  COST_UP: {
    group: 'Pricing and margin',
    name: 'Cost increases not passed on',
    how: (l) => `Items whose purchase cost rose ${l.value}% or more in the last 180 days, and the customers whose price has not changed since.${from(l)}`,
    amount: 'lower margin since the increase',
    next: 'Review the price for these customers.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  LATE_ORDER: {
    group: 'Purchasing and inventory',
    name: 'Overdue purchase orders',
    how: (l) => `Purchase orders ${l.value ? `more than ${some(l.value, 'day')} ` : ''}past their expected date and not fully received.${from(l)}`,
    amount: 'not received',
    next: 'Ask the supplier for a new date, or close the order.',
    needs: ['PURCHASE_ORDER'],
  },
  DEAD_STOCK: {
    group: 'Purchasing and inventory',
    name: 'Dead stock',
    how: (l) => `Items on hand${l.amount > 0 ? ` worth ${usd(l.amount)} or more at cost` : ''}, with no sales in ${some(l.value, 'month')} and no purchases in 90 days.`,
    amount: 'at cost',
    next: 'Offer it to the customers listed, or ask the supplier about a return.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  CUSTOMER_QUIET: {
    group: 'Customers',
    name: 'Inactive customers',
    how: (l) => `Customers with orders on five or more days who have been inactive far longer than their usual gap between orders, and for more than ${some(l.value, 'day')}.${from(l, 'Customers with sales')}`,
    amount: 'in sales in the year before they stopped',
    next: 'Contact the customer.',
    needs: ['INVOICE'],
    needsAll: true,
  },
};
