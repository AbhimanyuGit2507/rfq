import { z } from 'zod';
import { DecimalStringSchema } from './decimal.js';

export const ChannelSchema = z.enum([
  'REDIRECT',
  'UPLOAD',
  'GRAPH',
  'GMAIL',
  'META_WHATSAPP',
  'SMS',
]);
export type Channel = z.infer<typeof ChannelSchema>;

export const RfqIntentSchema = z.enum([
  'NEW_RFQ',
  'QUOTE_REVISION',
  'PURCHASE_ORDER',
  'ORDER_STATUS',
  'VENDOR_REPLY',
  'NOISE',
]);
export type RfqIntent = z.infer<typeof RfqIntentSchema>;

export const RfqStatusSchema = z.enum([
  'received',
  'parsing',
  'extracted',
  'matched',
  'drafted',
  'needs_attention',
  'needs_buyer',
  'closed',
  'failed',
]);
export type RfqStatus = z.infer<typeof RfqStatusSchema>;

export const QuoteVersionStatusSchema = z.enum([
  'draft',
  'in_review',
  'awaiting_approval',
  'approved',
  'sent',
  'superseded',
]);
export type QuoteVersionStatus = z.infer<typeof QuoteVersionStatusSchema>;

export const QuoteOutcomeSchema = z.enum(['won', 'lost', 'expired']);
export type QuoteOutcome = z.infer<typeof QuoteOutcomeSchema>;

export const StageNameSchema = z.enum([
  'intake.receive',
  'understand.classify',
  'understand.parse',
  'understand.extract',
  'customers.resolve',
  'match.lines',
  'price.draft',
  'rules.check',
  'notify.draft',
]);
export type StageName = z.infer<typeof StageNameSchema>;

export const JobPayloadSchema = z.object({
  tenantId: z.string().uuid(),
  entityId: z.string().uuid(),
  requestId: z.string().min(1),
  attempt: z.number().int().optional(),
});
export type JobPayload = z.infer<typeof JobPayloadSchema>;

export const NormalisedAttachmentSchema = z.object({
  attachmentId: z.string().uuid(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  storageKey: z.string(),
  sha256: z.string().length(64),
});

export const NormalisedMessageSchema = z.object({
  tenantId: z.string().uuid(),
  mailboxId: z.string().uuid(),
  channel: ChannelSchema,
  externalMessageId: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  externalThreadId: z.string().nullable(),
  sender: z.object({
    address: z.string(),
    name: z.string().nullable(),
  }),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string().nullable(),
  bodyText: z.string(),
  bodyHtmlKey: z.string().nullable(),
  rawKey: z.string(),
  receivedAt: z.string().datetime(),
  attachments: z.array(NormalisedAttachmentSchema),
});
export type NormalisedMessage = z.infer<typeof NormalisedMessageSchema>;

export const CellRefSchema = z.object({
  attachmentId: z.string().uuid(),
  sheet: z.string().optional(),
  row: z.number().int().optional(),
  col: z.number().int().optional(),
  page: z.number().int().optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
});
export type CellRef = z.infer<typeof CellRefSchema>;

export const DocumentKindSchema = z.enum([
  'xlsx',
  'csv',
  'pdf_digital',
  'pdf_scan',
  'image',
  'docx',
  'other',
]);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const ParsedDocumentSchema = z.object({
  attachmentId: z.string().uuid(),
  kind: DocumentKindSchema,
  tables: z.array(
    z.object({
      ref: CellRefSchema,
      headerRowIndex: z.number().int().nullable(),
      /** What a sheet says above its column headings. */
      above: z.string().optional(),
      headers: z.array(z.string()),
      rows: z.array(z.array(z.string())),
      rowRefs: z.array(CellRefSchema),
    }),
  ),
  textBlocks: z.array(z.object({ ref: CellRefSchema, text: z.string() })),
  scanPages: z.array(z.object({ page: z.number().int(), imageKey: z.string() })),
  warnings: z.array(z.string()),
});
export type ParsedDocument = z.infer<typeof ParsedDocumentSchema>;

export const LineSourceSchema = CellRefSchema.extend({
  via: z.enum(['table', 'free_text', 'scan']),
});

export const ExtractedLineSchema = z.object({
  lineNo: z.number().int(),
  rawText: z.string(),
  qty: DecimalStringSchema.nullable(),
  uomRaw: z.string().nullable(),
  partNumberRaw: z.string().nullable(),
  descriptionRaw: z.string().nullable(),
  attributes: z.record(z.string(), z.unknown()),
  source: LineSourceSchema,
});
export type ExtractedLine = z.infer<typeof ExtractedLineSchema>;

export const ExtractedHeaderSchema = z.object({
  customerHints: z.object({
    companyName: z.string().nullable(),
    accountNumber: z.string().nullable(),
  }),
  contact: z.object({
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
  }),
  shipTo: z.object({ raw: z.string().nullable() }),
  requestedDate: z.string().nullable(),
  requestedDateRaw: z.string().nullable(),
  buyerReference: z.string().nullable(),
  quoteReference: z.string().nullable(),
  notes: z.string().nullable(),
});
export type ExtractedHeader = z.infer<typeof ExtractedHeaderSchema>;

export const MatchStageSchema = z.enum([
  'EXACT',
  'ALIAS_CUSTOMER',
  'ALIAS_TENANT',
  'LEARNED',
  'RETRIEVAL',
  'MANUAL',
  'SUBSTITUTE',
]);
export type MatchStage = z.infer<typeof MatchStageSchema>;

export const AttributeConflictSchema = z.object({
  attribute: z.string(),
  requested: z.string(),
  item: z.string(),
});

export const EvidenceSchema = z.object({
  attribute: z.string(),
  state: z.enum([
    'match',
    'conflict',
    'missing_on_item',
    'item_less_specific',
    'buyer_less_specific',
    'buyer_ambiguous',
    'not_stated',
    // Words, not attributes: something was written that nothing else here accounts for.
    'buyer_adds',
    'item_adds',
  ]),
  requested: z.string().nullable(),
  item: z.string().nullable(),
  reliability: z.enum(['high', 'medium', 'low']),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

export const MatchDecisionSchema = z.enum(['matched', 'needs_choice', 'no_match']);
export type MatchDecision = z.infer<typeof MatchDecisionSchema>;

export const MatchCandidateSchema = z.object({
  catalogItemId: z.string().uuid(),
  score: z.number(),
  stage: z.enum(['EXACT', 'ALIAS_CUSTOMER', 'ALIAS_TENANT', 'LEARNED', 'RETRIEVAL']),
  tier: z.number().int().optional(),
  conflicts: z.array(AttributeConflictSchema),
  sku: z.string().optional(),
  name: z.string().optional(),
  evidence: z.array(EvidenceSchema).optional(),
});
export type MatchCandidate = z.infer<typeof MatchCandidateSchema>;

export const MatchResultSchema = z.object({
  lineNo: z.number().int(),
  /** Set only when `decision` is `matched`. An unsure line never carries an item. */
  chosen: MatchCandidateSchema.nullable(),
  /** Items to offer the rep, best first. */
  alternatives: z.array(MatchCandidateSchema).max(5),
  /** Optional so results stored before decisions existed still parse. */
  decision: MatchDecisionSchema.optional(),
  /** Why the line was or was not matched, in words a rep can act on. */
  reason: z.string().optional(),
  confidence: z.number().min(0).max(1),
  relaxedTier: z.number().int().nullable(),
  /** The item the model named, where nothing was open but whether these wordings mean the same. An approved quote answers it. */
  unsure: z.object({ itemId: z.string().uuid(), pairs: z.array(z.object({ buyer: z.string(), item: z.string() })) }).optional(),
  /** What the company's own learner was sure of, and what was done with it. Compared with the approved quote later. */
  learned: z.object({ itemId: z.string().uuid(), use: z.enum(['filled', 'check', 'offered', 'watched']) }).optional(),
});
export type MatchResult = z.infer<typeof MatchResultSchema>;

