import type { ErpDocumentKind } from './erp.js';

/** Places where a distributor loses money without noticing. Each is worked out from the ERP's own records (ADR-039). */
export const MONEY_KINDS = [
  'BILL_OVER_PRICE', 'BILL_OVER_QTY', 'BILL_TWICE', 'DELIVERED_NOT_BILLED', 'SOLD_BELOW_COST', 'COST_UP', 'OVERDUE', 'CUSTOMER_QUIET', 'LATE_ORDER', 'DEAD_STOCK',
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

export interface MoneyKindWords {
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
  BILL_OVER_PRICE: {
    name: 'Billed above the agreed price',
    how: 'The price on a supplier’s bill against the price on your purchase order.',
    amount: 'billed too much',
    next: 'Ask the supplier for a credit, or correct the purchase order.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  BILL_OVER_QTY: {
    name: 'Billed for more than you got',
    how: 'The quantity on a supplier’s bills against what you ordered and what came in.',
    amount: 'billed too much',
    next: 'Count what came in, and ask the supplier for a credit.',
    needs: ['BILL', 'PURCHASE_ORDER'],
  },
  BILL_TWICE: {
    name: 'Bill entered twice',
    how: 'Bills from one supplier with the same amount and the same number, also when it was typed differently.',
    amount: 'at risk of being paid twice',
    next: 'Look at both bills. Void one, or ask for the money back.',
    needs: ['BILL'],
  },
  DELIVERED_NOT_BILLED: {
    name: 'Delivered but not invoiced',
    how: 'What was delivered on a sales order against what was invoiced, a week after the order.',
    amount: 'not invoiced',
    next: 'Invoice what was delivered.',
    needs: ['SALES_ORDER'],
  },
  SOLD_BELOW_COST: {
    name: 'Sold below cost',
    how: 'The price on your invoices of the last 90 days against what you last paid for the item before that day.',
    amount: 'lost',
    next: 'Correct the customer’s price, or mark it as intended.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  COST_UP: {
    name: 'Cost went up, price did not',
    how: 'Items whose purchase price rose by 3% or more in the last 180 days, and customers who still pay what they paid before.',
    amount: 'less earned since the increase',
    next: 'Raise the price for these customers.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
  OVERDUE: {
    name: 'Invoices past due',
    how: 'What is still open on invoices whose due date has passed, for each customer.',
    amount: 'past due',
    next: 'Call the customer.',
    needs: ['INVOICE'],
  },
  CUSTOMER_QUIET: {
    name: 'Regular customers who stopped buying',
    how: 'Customers who bought on at least five days, and have now been away for much longer than they ever were.',
    amount: 'bought in the year before they stopped',
    next: 'Call them and ask why.',
    needs: ['INVOICE'],
    needsAll: true,
  },
  LATE_ORDER: {
    name: 'Late from the supplier',
    how: 'Purchase orders whose expected date passed more than three days ago and that have not come whole.',
    amount: 'still to come',
    next: 'Ask the supplier for a new date, or close the order.',
    needs: ['PURCHASE_ORDER'],
  },
  DEAD_STOCK: {
    name: 'Stock nobody buys',
    how: 'Items in stock that were not sold for a year and not bought in for 90 days, worth $100 or more at cost.',
    amount: 'at cost',
    next: 'Offer it to the customers named here, or send it back to the supplier.',
    needs: ['INVOICE', 'BILL'],
    needsAll: true,
  },
};
