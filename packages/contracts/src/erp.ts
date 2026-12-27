import { z } from 'zod';
import { DecimalStringSchema } from './decimal.js';
import { LiveCommercialSnapshotSchema } from './pricing.js';

export const ErpProviderSchema = z.enum([
  'CSV',
  'QBD_CONDUCTOR',
  'NETSUITE',
  'INTUIT',
  'ODOO',
  'ACUMATICA',
  'BC_ONLINE',
]);
export type ErpProvider = z.infer<typeof ErpProviderSchema>;

export const DocTypeSchema = z.enum(['ESTIMATE', 'SALES_ORDER']);
export type DocType = z.infer<typeof DocTypeSchema>;

export const DraftErpDocumentSchema = z.object({
  docType: DocTypeSchema,
  reference: z.string(),
  erpCustomerId: z.string(),
  shipToRef: z.string().optional(),
  date: z.string(),
  expiry: z.string().optional(),
  memo: z.string().optional(),
  buyerPo: z.string().optional(),
  lines: z.array(
    z.object({
      erpItemId: z.string(),
      qty: DecimalStringSchema,
      uom: z.string(),
      unitPrice: DecimalStringSchema,
      description: z.string().optional(),
    }),
  ),
  freight: z
    .object({
      erpItemId: z.string(),
      amount: DecimalStringSchema,
    })
    .optional(),
});
export type DraftErpDocument = z.infer<typeof DraftErpDocumentSchema>;

export const ValidationReportSchema = z.object({
  ok: z.boolean(),
  errors: z.array(
    z.object({
      code: z.string(),
      message: z.string(),
      lineIndex: z.number().int().optional(),
    }),
  ),
  taxAmount: DecimalStringSchema.optional(),
});
export type ValidationReport = z.infer<typeof ValidationReportSchema>;

export const ErpDocRefSchema = z.object({
  erpExternalId: z.string(),
  erpReference: z.string(),
  /** The document is in the ERP but was not completed, such as a sales order that is still a draft. */
  unfinished: z.boolean().optional(),
});
export type ErpDocRef = z.infer<typeof ErpDocRefSchema>;

export const ErpWriteResultSchema = z.object({
  erpExternalId: z.string(),
  erpReference: z.string(),
  rawResponse: z.unknown().optional(),
  /** `csv_export` means nothing was written to an accounting system; `exportCsv` holds the file to import. */
  mode: z.enum(['erp', 'csv_export']).optional(),
  exportCsv: z.string().optional(),
  /** Where the saved document is not what was sent. */
  differences: z.array(z.string()).optional(),
});
export type ErpWriteResult = z.infer<typeof ErpWriteResultSchema>;

export const HealthReportSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['healthy', 'degraded', 'offline']),
  message: z.string().optional(),
  checkedAt: z.string(),
});
export type HealthReport = z.infer<typeof HealthReportSchema>;

export interface SyncCursor {
  entity: 'catalog' | 'customers' | 'price_rules' | 'vendors';
  cursor: string | null;
}

export interface CatalogPage {
  items: Array<{
    erpItemId: string;
    sku: string;
    /** Name that is unique in the ERP, when `sku` alone may repeat (QuickBooks sub-items). */
    fullName?: string | null;
    mpn?: string | null;
    upc?: string | null;
    itemType?: 'inventory' | 'non_inventory' | 'assembly' | 'group' | 'service';
    name: string;
    description?: string | null;
    categoryCode?: string | null;
    brand?: string | null;
    baseUom: string;
    uomConversions: Array<{ uom: string; factor: string; sellable: boolean; purchasable?: boolean }>;
    listPrice?: string | null;
    standardCost?: string | null;
    qtyOnHand?: string | null;
    qtyAvailable?: string | null;
    isActive: boolean;
  }>;
  nextCursor: string | null;
  isFullSync: boolean;
}

export interface CustomerPage {
  customers: Array<{
    erpCustomerId: string;
    name: string;
    emailDomains: string[];
    priceLevel?: string | null;
    terms?: string | null;
    taxCode?: string | null;
    creditLimit?: string | null;
    openBalance?: string | null;
    creditHold?: boolean;
    isActive: boolean;
    contacts?: Array<{ name?: string | null; email?: string | null; phone?: string | null }>;
    shipTos?: Array<{ erpRef?: string | null; raw: string; isDefault?: boolean }>;
  }>;
  nextCursor: string | null;
  isFullSync: boolean;
}

export interface PriceRulePage {
  rules: Array<{
    erpCustomerId?: string | null;
    erpItemId?: string | null;
    categoryCode?: string | null;
    ruleType: 'FIXED_PRICE' | 'PCT_OFF_LIST' | 'COST_PLUS_PCT' | 'QTY_BREAK' | 'PRICE_LEVEL';
    rulePayload: Record<string, unknown>;
    priority: number;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
  }>;
  nextCursor: string | null;
}

export interface VendorPage {
  vendors: Array<{
    erpVendorId: string;
    name: string;
    emails: string[];
    preferredCategories: string[];
  }>;
  nextCursor: string | null;
}

/** The records of buying and selling that the app can keep a copy of (ADR-039). */
export const ERP_DOCUMENT_KINDS = ['INVOICE', 'CREDIT_MEMO', 'BILL', 'VENDOR_CREDIT', 'PURCHASE_ORDER', 'SALES_ORDER'] as const;
export type ErpDocumentKind = (typeof ERP_DOCUMENT_KINDS)[number];

/** One invoice, bill or order as the ERP has it. Days are written 2026-12-31, amounts and quantities as decimals. */
export const ERP_DOCUMENT_WORDS: Record<ErpDocumentKind, string> = {
  INVOICE: 'Invoices', CREDIT_MEMO: 'Credit memos', BILL: 'Supplier bills', VENDOR_CREDIT: 'Supplier credits', PURCHASE_ORDER: 'Purchase orders', SALES_ORDER: 'Sales orders',
};

export interface ConnectionCheckRow {
  area: string;
  name: string;
  value: string;
  /** `look` is worth a look, `stop` keeps the connection from working. */
  state: 'ok' | 'look' | 'stop';
  hint: string;
}

/** What arrived from an ERP, to hold against its own reports. */
export interface ConnectionCheck {
  provider: string;
  checkedAt: string;
  rows: ConnectionCheckRow[];
  /** Newest first. Empty until invoices and bills have been read. */
  months: Array<{ month: string } & Record<'invoices' | 'bills', { count: number; total: string }>>;
}

export interface ErpDocument {
  kind: ErpDocumentKind;
  erpDocumentId: string;
  /** The customer or supplier. */
  partyId: string | null;
  partyName: string | null;
  /** The name of the customer, when the party is one of its jobs. */
  jobOf?: string;
  number: string | null;
  /** The number the other side gave it: a supplier's invoice number, or a customer's purchase order number. */
  theirNumber: string | null;
  date: string;
  dueDate: string | null;
  expectedDate: string | null;
  total: string;
  /** What is still to be paid or used. Null for orders. */
  openAmount: string | null;
  /** Something is still to come: a payment, goods or an invoice. */
  isOpen: boolean;
  /** Set only when it is not in the company's own currency. Its amounts cannot be compared with the others. */
  foreignCurrency: string | null;
  /** Other documents it belongs to, such as `PURCHASE_ORDER:123`. */
  links: string[];
  lines: ErpDocumentLine[];
}

export interface ErpDocumentLine {
  erpItemId: string | null;
  description: string | null;
  qty: string | null;
  /** The unit in the ERP's words. Null is the item's own unit. */
  uom: string | null;
  /** How many of the item's own unit one of `uom` is. Left out when the connector cannot tell. */
  unitSize?: string | null;
  unitPrice: string | null;
  amount: string | null;
  /** On orders, in the unit of the line. Null when the ERP does not keep count. */
  qtyReceived?: string | null;
  qtyBilled?: string | null;
  qtyDelivered?: string | null;
}

export type ErpDocumentQuery = { kind: ErpDocumentKind } & (
  | { from: string; to: string }
  | { changedSince: string }
  | { ids: string[] }
);

export interface ErpDocumentAnswer {
  documents: ErpDocument[];
  /** Asked for, or changed, and no longer a valid document: deleted, cancelled or put back to a draft. */
  removed: string[];
}

export interface ChangeSet {
  entities: Array<{ entity: string; externalId: string }>;
}

export const LiveSnapshotResponseSchema = LiveCommercialSnapshotSchema;

