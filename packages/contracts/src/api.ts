import { z } from 'zod';
import { NonNegativeDecimalSchema, PriceSchema, QuantitySchema } from './decimal.js';
import { FreightSchema, RuleTypeSchema } from './pricing.js';
import { UserRoleSchema } from './permissions.js';

export const ApiErrorCodeSchema = z.enum([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_FAILED',
  'VERSION_CONFLICT',
  'INVALID_TRANSITION',
  'BLOCKING_EXCEPTIONS',
  'ERP_UNAVAILABLE',
  'ERP_VALIDATION_FAILED',
  'RATE_LIMITED',
  'PLAN_LIMIT',
  'INTERNAL',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: ApiErrorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
    requestId: z.string(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export const PaginationQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const LoginRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const MfaVerifyRequestSchema = z.object({
  pendingToken: z.string().min(1),
  code: z.string().length(6),
});

export const CreateUserRequestSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(200),
  role: UserRoleSchema,
  password: z.string().min(10).max(128).optional(),
});

export const QuoteHeaderPatchSchema = z.object({
  rowVersion: z.number().int().positive(),
  customerId: z.string().uuid().nullable().optional(),
  shipTo: z.string().max(2000).nullable().optional(),
  requestedDate: z.string().max(200).nullable().optional(),
  validityDays: z.number().int().min(1).max(365).optional(),
  /** The last day the buyer can accept. */
  validUntil: z
    .string()
    .date('Has to be a date')
    .refine((d) => d >= new Date().toISOString().slice(0, 10), 'The date has to be today or later')
    .optional(),
  terms: z.string().max(5000).nullable().optional(),
  notes: z.string().max(10000).nullable().optional(),
  freight: FreightSchema.extend({ value: NonNegativeDecimalSchema }).nullable().optional(),
  /** Somebody opened the files that could not be read, and nothing is missing from the quote. */
  filesChecked: z.literal(true).optional(),
});

export const QuoteLinePatchSchema = z.object({
  rowVersion: z.number().int().positive(),
  qty: QuantitySchema.optional(),
  uom: z.string().min(1).max(20).optional(),
  /** `null` drops a typed price and goes back to the catalog or ERP price. */
  unitPrice: PriceSchema.nullable().optional(),
  manualPriceReason: z.string().max(1000).optional(),
  /** What an item that is not in the catalog is called on the quote. */
  description: z.string().trim().min(1).max(500).optional(),
  note: z.string().max(5000).nullable().optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
});

export const QuoteLineCreateSchema = z.object({
  rowVersion: z.number().int().positive(),
  catalogItemId: z.string().uuid().optional(),
  rawBuyerText: z.string().max(5000).optional(),
  qty: QuantitySchema,
  uom: z.string().min(1).max(20),
  unitPrice: PriceSchema.optional(),
  note: z.string().max(5000).optional(),
});

export const QuoteLineSwapSchema = z.object({
  rowVersion: z.number().int().positive(),
  catalogItemId: z.string().uuid(),
  /** Another item this time only. It is not remembered as what the customer means by these words. */
  substitute: z.boolean().optional(),
});

export const QuoteSubmitSchema = z.object({
  rowVersion: z.number().int().positive(),
});

export const QuoteDecisionSchema = z.object({
  /** The version on the manager's screen. Another one may be waiting by now. */
  version: z.number().int().positive(),
  rowVersion: z.number().int().positive(),
  note: z.string().max(1000).optional(),
});

export const QuoteOutcomeSetSchema = z.object({
  outcome: z.enum(['won', 'lost']),
  reason: z.string().max(500).optional(),
});

export const PriceRuleCreateSchema = z.object({
  customerId: z.string().uuid().nullable().optional(),
  catalogItemId: z.string().uuid().nullable().optional(),
  categoryCode: z.string().nullable().optional(),
  ruleType: RuleTypeSchema,
  rulePayload: z.record(z.string(), z.unknown()),
  priority: z.number().int().min(1).max(10000).default(100),
  effectiveFrom: z.string().nullable().optional(),
  effectiveTo: z.string().nullable().optional(),
});

export const SocketEventNameSchema = z.enum([
  'rfq.new',
  'rfq.updated',
  'quote.updated',
  'quote.viewing',
  'approval.requested',
  'sync.progress',
  'erp.writeback',
  'followup.due',
  'notification',
  'buyer.replied',
]);
export type SocketEventName = z.infer<typeof SocketEventNameSchema>;

export const SocketEventPayloadSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type SocketEventPayload = z.infer<typeof SocketEventPayloadSchema>;

