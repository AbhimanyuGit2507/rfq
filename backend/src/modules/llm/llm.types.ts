import { z } from 'zod';
import { DecimalStringSchema, ExtractedHeaderSchema, RfqIntentSchema } from '@cd/contracts';

export type TaskName =
  | 'classify'
  | 'map_columns'
  | 'extract_lines'
  | 'extract_header'
  | 'read_scan'
  | 'enrich_item'
  | 'rerank'
  | 'draft_clarification'
  | 'draft_followup_opener'
  | 'parse_vendor_reply'
  | 'copilot';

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
  attributes: z.record(z.string(), z.number().int()).default({}),
  confidence: z.object({
    qty: z.number().min(0).max(1),
    description: z.number().min(0).max(1),
  }),
});
export type MapColumnsOutput = z.infer<typeof MapColumnsOutputSchema>;

export const LlmExtractedLineSchema = z.object({
  lineNo: z.number().int(),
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
      uom: z.string().default('EA'),
      leadTimeDays: z.number().int().nullable().default(null),
      moq: DecimalStringSchema.nullable().default(null),
    }),
  ),
  validUntil: z.string().nullable().default(null),
  freightAmount: DecimalStringSchema.nullable().default(null),
});
export type ParseVendorReplyOutput = z.infer<typeof ParseVendorReplyOutputSchema>;

export const CopilotOutputSchema = z.object({
  answer: z.string(),
  proposedAction: z
    .object({
      type: z.enum(['create_draft_quote', 'add_quote_line', 'schedule_followup']),
      summary: z.string(),
      params: z.record(z.string(), z.unknown()),
    })
    .nullable()
    .default(null),
});
export type CopilotOutput = z.infer<typeof CopilotOutputSchema>;

export const TASK_SCHEMAS: Record<TaskName, z.ZodTypeAny> = {
  classify: ClassifyOutputSchema,
  map_columns: MapColumnsOutputSchema,
  extract_lines: ExtractLinesOutputSchema,
  extract_header: ExtractHeaderOutputSchema,
  read_scan: ReadScanOutputSchema,
  enrich_item: EnrichItemOutputSchema,
  rerank: RerankOutputSchema,
  draft_clarification: DraftClarificationOutputSchema,
  draft_followup_opener: DraftFollowupOpenerOutputSchema,
  parse_vendor_reply: ParseVendorReplyOutputSchema,
  copilot: CopilotOutputSchema,
};

export interface ProviderInvokeResult {
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: string;
}

export interface LlmProviderAdapter {
  readonly name: string;
  invoke(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imagesBase64?: string[];
    timeoutMs: number;
  }): Promise<ProviderInvokeResult>;
}

