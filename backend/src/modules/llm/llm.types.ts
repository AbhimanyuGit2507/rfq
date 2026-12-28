import { z } from 'zod';
import { DecimalStringSchema, ExtractedHeaderSchema, RfqIntentSchema } from '@cd/contracts';
import { LLM_TASK_NAMES, type LlmEffort, type LlmTaskName } from '../../common/config.js';

export const TASK_NAMES = LLM_TASK_NAMES;
export type TaskName = LlmTaskName;

export const ClassifyOutputSchema = z.object({
  requests: z
    .array(
      z.object({
        intent: RfqIntentSchema,
        confidence: z.number().min(0).max(1),
        attachmentIds: z.array(z.string()),
        bodySpan: z.object({ start: z.number().int(), end: z.number().int() }).optional(),
        summary: z.string(),
      }),
    )
    .min(1),
});
export type ClassifyOutput = z.infer<typeof ClassifyOutputSchema>;

export const MapColumnsOutputSchema = z.object({
  qty: z.number().int().nullable(),
  uom: z.number().int().nullable(),
  partNumber: z.number().int().nullable(),
  description: z.number().int().nullable(),
  customerPartNumber: z.number().int().nullable(),
  manufacturer: z.number().int().nullable(),
  lineNumber: z.number().int().nullable(),
  notes: z.number().int().nullable(),
  /** Price column of a purchase order or a target-price column of an RFQ. */
  unitPrice: z.number().int().nullable().default(null),
  attributes: z.record(z.string(), z.number().int()).default({}),
  confidence: z.object({
    qty: z.number().min(0).max(1),
    description: z.number().min(0).max(1),
  }),
});
export type MapColumnsOutput = z.infer<typeof MapColumnsOutputSchema>;

export const LlmExtractedLineSchema = z.object({
  lineNo: z.number().int(),
  /** Scans only: the page number, as given in the input, that the line was read from. */
  page: z.number().int().nullable().optional(),
  rawText: z.string(),
  qty: DecimalStringSchema.nullable(),
  uomRaw: z.string().nullable(),
  partNumberRaw: z.string().nullable(),
  descriptionRaw: z.string().nullable(),
  attributes: z.record(z.string(), z.unknown()).default({}),
});

export const ExtractLinesOutputSchema = z.object({
  lines: z.array(LlmExtractedLineSchema),
});
export type ExtractLinesOutput = z.infer<typeof ExtractLinesOutputSchema>;

export const ExtractHeaderOutputSchema = ExtractedHeaderSchema;
export type ExtractHeaderOutput = z.infer<typeof ExtractHeaderOutputSchema>;

/** What a buyer wants changed on a quote they were sent. */
export const ReadChangesOutputSchema = z.object({
  changes: z.array(
    z.object({
      action: z.enum(['quantity', 'remove', 'add']),
      lineNo: z.number().int().nullable(),
      qty: DecimalStringSchema.nullable(),
      uom: z.string().nullable(),
      text: z.string(),
      partNumber: z.string().nullable(),
      description: z.string().nullable(),
    }),
  ),
  separateRequest: z.boolean(),
});
export type ReadChangesOutput = z.infer<typeof ReadChangesOutputSchema>;

export const ReadScanOutputSchema = z.object({
  lines: z.array(LlmExtractedLineSchema),
  header: ExtractedHeaderSchema.optional(),
});
export type ReadScanOutput = z.infer<typeof ReadScanOutputSchema>;

export const EnrichItemOutputSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      specs: z.record(z.string(), z.unknown()),
    }),
  ),
});
export type EnrichItemOutput = z.infer<typeof EnrichItemOutputSchema>;

export const RerankOutputSchema = z.object({
  results: z.array(
    z.object({
      lineNo: z.number().int(),
      orderedIds: z.array(z.string()),
      conflicts: z
        .array(
          z.object({
            idShort: z.string(),
            attribute: z.string(),
            requested: z.string(),
            item: z.string(),
          }),
        )
        .default([]),
      /** The item the model says the buyer means. Only used once its proof was checked. */
      pick: z.string().nullable().default(null),
      proof: z.array(z.object({ buyer: z.string(), item: z.string() })).default([]),
      alsoFits: z.array(z.string()).default([]),
      ask: z.array(z.string()).default([]),
    }),
  ),
});
export type RerankOutput = z.infer<typeof RerankOutputSchema>;

export const DraftClarificationOutputSchema = z.object({
  subject: z.string(),
  body: z.string(),
});
export type DraftClarificationOutput = z.infer<typeof DraftClarificationOutputSchema>;

export const DraftFollowupOpenerOutputSchema = z.object({
  opener: z.string(),
});

export const ParseVendorReplyOutputSchema = z.object({
  lines: z.array(
    z.object({
      lineRef: z.string().nullable(),
      description: z.string().nullable(),
      unitPrice: DecimalStringSchema,
      uom: z.string().nullable().default(null),
      leadTimeDays: z.number().int().nullable().default(null),
      moq: DecimalStringSchema.nullable().default(null),
    }),
  ),
  validUntil: z.string().nullable().default(null),
  freightAmount: DecimalStringSchema.nullable().default(null),
});
export type ParseVendorReplyOutput = z.infer<typeof ParseVendorReplyOutputSchema>;

/** One step of the assistant: things to look up, or else the answer. */
export const AssistantOutputSchema = z.object({
  calls: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.string()) })).default([]),
  answer: z.string().default(''),
  next: z.array(z.string()).default([]),
});
export type AssistantOutput = z.infer<typeof AssistantOutputSchema>;

export const TASK_SCHEMAS: Record<TaskName, z.ZodTypeAny> = {
  classify: ClassifyOutputSchema,
  map_columns: MapColumnsOutputSchema,
  extract_lines: ExtractLinesOutputSchema,
  extract_header: ExtractHeaderOutputSchema,
  read_changes: ReadChangesOutputSchema,
  read_scan: ReadScanOutputSchema,
  enrich_item: EnrichItemOutputSchema,
  rerank: RerankOutputSchema,
  draft_clarification: DraftClarificationOutputSchema,
  draft_followup_opener: DraftFollowupOpenerOutputSchema,
  parse_vendor_reply: ParseVendorReplyOutputSchema,
  assistant: AssistantOutputSchema,
};

export interface ProviderInvokeResult {
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  /** null when the model is not in the price table; never a guess. */
  costUsd: string | null;
}

export interface ProviderInvokeParams {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  imagesBase64?: string[];
  timeoutMs: number;
  /** Strict JSON Schema of the answer. */
  schemaName: string;
  schema: Record<string, unknown>;
  effort: LlmEffort;
  maxOutputTokens: number;
}

export interface LlmProviderAdapter {
  readonly name: string;
  invoke(params: ProviderInvokeParams): Promise<ProviderInvokeResult>;
}

/** The provider answered, but the answer must not be parsed (refused, cut off, empty). */
export class LlmResponseError extends Error {
  constructor(
    message: string,
    readonly usage: { inputTokens: number; outputTokens: number; costUsd: string | null },
  ) {
    super(message);
    this.name = 'LlmResponseError';
  }
}
