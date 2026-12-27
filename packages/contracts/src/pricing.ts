import { z } from 'zod';
import { DecimalStringSchema } from './decimal.js';

export const UomConversionSchema = z.object({
  uom: z.string().min(1),
  factor: DecimalStringSchema,
  sellable: z.boolean(),
  purchasable: z.boolean().optional(),
});
export type UomConversion = z.infer<typeof UomConversionSchema>;

export const ItemPricingDataSchema = z.object({
  catalogItemId: z.string().uuid(),
  erpItemId: z.string().optional(),
  sku: z.string().optional(),
  description: z.string().nullable().optional(),
  baseUom: z.string().min(1),
  conversions: z.array(UomConversionSchema),
  listPrice: DecimalStringSchema.nullable(),
  standardCost: DecimalStringSchema.nullable(),
  costUpdatedAt: z.string().nullable(),
  categoryCode: z.string().nullable(),
  isActive: z.boolean(),
});
export type ItemPricingData = z.infer<typeof ItemPricingDataSchema>;

export const LiveItemSchema = z.object({
  erpItemId: z.string(),
  unitPrice: DecimalStringSchema.optional(),
  priceUom: z.string().optional(),
  /** `standard` is what everyone pays. Without it the price is taken as agreed with this customer. */
  priceKind: z.enum(['contract', 'standard']).optional(),
  /** Prices from a larger quantity on, counted in `priceUom`. `unitPrice` holds below the first one. */
  priceBreaks: z
    .array(z.object({ minQty: DecimalStringSchema, unitPrice: DecimalStringSchema, priceKind: z.enum(['contract', 'standard']) }))
    .optional(),
  unitCost: DecimalStringSchema.optional(),
  qtyAvailable: DecimalStringSchema.optional(),
  byWarehouse: z.array(z.object({ code: z.string(), qty: DecimalStringSchema })).optional(),
  isActive: z.boolean(),
  validUoms: z.array(z.string()),
});
export type LiveItem = z.infer<typeof LiveItemSchema>;

export const LiveCommercialSnapshotSchema = z.object({
  at: z.string(),
  live: z.boolean(),
  /** An ERP is connected but gave no answer, so the customer's own prices may be missing. */
  unchecked: z.boolean().optional(),
  /** Prices the ERP has for this customer that could not be used, and why. */
  priceNote: z.string().optional(),
  items: z.record(z.string(), LiveItemSchema),
  customer: z
    .object({
      creditLimit: DecimalStringSchema.optional(),
      openBalance: DecimalStringSchema.optional(),
      openOrders: DecimalStringSchema.optional(),
      creditHold: z.boolean(),
    })
    .optional(),
});
export type LiveCommercialSnapshot = z.infer<typeof LiveCommercialSnapshotSchema>;

export const RuleTypeSchema = z.enum([
  'FIXED_PRICE',
  'PCT_OFF_LIST',
  'COST_PLUS_PCT',
  'QTY_BREAK',
  'PRICE_LEVEL',
]);
export type RuleType = z.infer<typeof RuleTypeSchema>;

export const FixedPricePayloadSchema = z.object({
  unit_price: DecimalStringSchema,
  uom: z.string().min(1),
});

export const PctOffListPayloadSchema = z.object({
  pct: DecimalStringSchema,
});

export const CostPlusPctPayloadSchema = z.object({
  pct: DecimalStringSchema,
  cost_basis: z.enum(['standard', 'live']).default('standard'),
});

export const QtyBreakPayloadSchema = z.object({
  uom: z.string().min(1),
  breaks: z
    .array(
      z.object({
        min_qty: DecimalStringSchema,
        unit_price: DecimalStringSchema,
      }),
    )
    .min(1),
});

/** What customers on a price level pay: a change from list price ("-10" is 10% less), or a price per base unit. */
export const PriceLevelPayloadSchema = z.union([
  z.object({ level: z.string().min(1), pct: DecimalStringSchema }).strict(),
  z.object({ level: z.string().min(1), unit_price: DecimalStringSchema }).strict(),
]);

export const RulePayloadByType = {
  FIXED_PRICE: FixedPricePayloadSchema,
  PCT_OFF_LIST: PctOffListPayloadSchema,
  COST_PLUS_PCT: CostPlusPctPayloadSchema,
  QTY_BREAK: QtyBreakPayloadSchema,
  PRICE_LEVEL: PriceLevelPayloadSchema,
} as const;

export const PriceSourceSchema = z.enum([
  'ERP_CONTRACT',
  'LOCAL_RULE',
  'CATALOG_TIER',
  'CATALOG_BASE',
  'MANUAL',
  'VENDOR_QUOTE',
]);
export type PriceSource = z.infer<typeof PriceSourceSchema>;

export const ExceptionCodeSchema = z.enum([
  'CUSTOMER_UNKNOWN',
  'CRITICAL_CREDIT_HOLD',
  'MARGIN_FLOOR_BREACH',
  'OVER_APPROVAL_TOTAL',
  'NO_PRICE',
  'UOM_UNKNOWN',
  'UOM_AMBIGUOUS',
  'ITEM_INACTIVE',
  'LOW_SKU_CONFIDENCE',
  'UNMATCHED_LINE',
  'BROKEN_PACK_WARNING',
  'UOM_CONVERSION_APPLIED',
  'UOM_ASSUMED',
  'STALE_COST_ALERT',
  'NO_COST',
  'QTY_ANOMALY',
  'MISSING_QTY',
  'INSUFFICIENT_STOCK',
  'PRICES_NOT_LIVE',
  'MISSING_REQUIRED_FIELDS',
  'SCAN_SOURCE',
  'FILE_NOT_READ',
  'BUYER_REQUIREMENTS',
  'DUPLICATE_LINE',
  'QUOTE_EXPIRED',
  'DUPLICATE_PO',
  'PRICE_BELOW_QUOTE',
  'SHIP_TO_CHANGED',
  'QTY_CHANGED',
  'NEW_LINE',
  'MISSING_LINE',
]);
export type ExceptionCode = z.infer<typeof ExceptionCodeSchema>;

export const ExceptionSeveritySchema = z.enum(['info', 'warning', 'critical']);
export type ExceptionSeverity = z.infer<typeof ExceptionSeveritySchema>;

export const RuleExceptionSchema = z.object({
  code: ExceptionCodeSchema,
  severity: ExceptionSeveritySchema,
  lineId: z.string().optional(),
  lineNo: z.number().int().optional(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type RuleException = z.infer<typeof RuleExceptionSchema>;

export const FreightSchema = z.object({
  mode: z.enum(['flat', 'pct']),
  value: DecimalStringSchema,
  label: z.string().max(100).default('Freight'),
});
export type FreightConfig = z.infer<typeof FreightSchema>;

export const PricedLineSchema = z.object({
  lineId: z.string().optional(),
  lineNo: z.number().int(),
  catalogItemId: z.string().uuid().nullable(),
  requestedQty: DecimalStringSchema.nullable(),
  requestedUom: z.string().nullable(),
  qty: DecimalStringSchema,
  uom: z.string(),
  conversionFactor: DecimalStringSchema,
  baseQty: DecimalStringSchema,
  unitPrice: DecimalStringSchema,
  priceSource: PriceSourceSchema,
  priceSourceRef: z.string().nullable(),
  priceExplanation: z.string(),
  unitCost: DecimalStringSchema.nullable(),
  costSource: z.string().nullable(),
  extendedPrice: DecimalStringSchema,
  margin: DecimalStringSchema.nullable(),
  isFreight: z.boolean().default(false),
});
export type PricedLine = z.infer<typeof PricedLineSchema>;

export const PricedQuoteSchema = z.object({
  lines: z.array(PricedLineSchema),
  subtotal: DecimalStringSchema,
  freightAmount: DecimalStringSchema,
  total: DecimalStringSchema,
  blendedMargin: DecimalStringSchema.nullable(),
});
export type PricedQuote = z.infer<typeof PricedQuoteSchema>;

