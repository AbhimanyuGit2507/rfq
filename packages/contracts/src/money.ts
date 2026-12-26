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

/** By the person who looks into them. Errors in documents come before what is only worth following up. */
export const MONEY_GROUPS = ['Payables', 'Receivables', 'Pricing and margin', 'Purchasing and inventory', 'Customers'] as const;

export interface MoneyKindWords {
  group: (typeof MONEY_GROUPS)[number];
  name: string;
  /** What was compared with what, so that the reader can judge it. */
  how: string;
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
    how: 'Bills from the same supplier with the same amount and the same bill number, including numbers typed differently.',
    amount: 'in possible duplicates',
    next: 'Compare the two bills. Void the duplicate, or request a refund if both were paid.',
    needs: ['BILL'],
  },
  BILL_OVER_PRICE: {
    group: 'Payables',
    name: 'Bill price above PO price',
    how: 'Compares the unit price on each supplier bill with the price on its purchase order.',
    amount: 'billed above PO price',
    next: 'Request a credit from the supplier, or correct the purchase order.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  BILL_OVER_QTY: {
    group: 'Payables',
    name: 'Billed quantity above received',
    how: 'Three-way match of ordered, received and billed quantities on each purchase order.',
    amount: 'billed but not received',
    next: 'Confirm the receipt, then request a credit from the supplier.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  DELIVERED_NOT_BILLED: {
    group: 'Receivables',
    name: 'Shipped, not invoiced',
    how: 'Compares shipped with invoiced quantities on sales orders older than a week.',
    amount: 'not invoiced',
    next: 'Invoice the shipped quantity.',
    needs: ['SALES_ORDER'],
  },
  OVERDUE: {
    group: 'Receivables',
    name: 'Past-due invoices',
    how: 'Open invoices past their due date, by customer.',
    amount: 'past due',
    next: 'Follow up with the customer.',
    needs: ['INVOICE'],
  },
  SOLD_BELOW_COST: {
    group: 'Pricing and margin',
    name: 'Sales below cost',
    how: 'Compares the price on invoices from the last 90 days with the item’s last purchase cost at the time of the sale.',
    amount: 'below cost',
    next: 'Correct the customer’s price, or dismiss it if it was intended.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  COST_UP: {
    group: 'Pricing and margin',
    name: 'Cost increases not passed on',
    how: 'Items whose purchase cost rose 3% or more in the last 180 days, and the customers whose price has not changed since.',
    amount: 'lower margin since the increase',
    next: 'Review the price for these customers.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  LATE_ORDER: {
    group: 'Purchasing and inventory',
    name: 'Overdue purchase orders',
    how: 'Purchase orders more than three days past their expected date and not fully received.',
    amount: 'not received',
    next: 'Ask the supplier for a new date, or close the order.',
    needs: ['PURCHASE_ORDER'],
  },
  DEAD_STOCK: {
    group: 'Purchasing and inventory',
    name: 'Dead stock',
    how: 'Items on hand worth $100 or more at cost, with no sales in 12 months and no purchases in 90 days.',
    amount: 'at cost',
    next: 'Offer it to the customers listed, or ask the supplier about a return.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  CUSTOMER_QUIET: {
    group: 'Customers',
    name: 'Inactive customers',
    how: 'Customers with orders on five or more days who have been inactive far longer than their usual gap between orders.',
    amount: 'in sales in the year before they stopped',
    next: 'Contact the customer.',
    needs: ['INVOICE'],
    needsAll: true,
  },
};
