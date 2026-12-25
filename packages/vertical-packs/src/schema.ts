import { z } from 'zod';

/**
 * `fit`: a substitute must have the same value, or it will not go where the original goes.
 * `primary`: the size itself; with no match on it there is no substitute.
 */
const AttributeSchema = z.discriminatedUnion('type', [
  z.object({
    key: z.string(),
    type: z.literal('length'),
    base_unit: z.string(),
    tolerance: z.string(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('text'),
    normalise: z.string().optional(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
  z.object({
    key: z.string(),
    type: z.literal('enum'),
    values: z.array(z.string()),
    synonyms: z.record(z.string(), z.string()).optional(),
    /** General value -> the specific values it covers, e.g. stainless -> 304, 316. */
    broader: z.record(z.string(), z.array(z.string())).optional(),
    /** Collect every stated value; two that disagree are reported as ambiguous. */
    collect: z.boolean().optional(),
    /** Not read inside a longer phrase of this attribute: "nylon insert lock nut" is not made of nylon. */
    not_within: z.string().optional(),
    reliability: z.enum(['high', 'medium', 'low']),
    fit: z.boolean().optional(),
    primary: z.boolean().optional(),
  }),
]);

export const VerticalPackSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  attributes: z.array(AttributeSchema),
  extractors: z.array(
    z.object({
      name: z.string(),
      regex: z.string(),
      emits: z.record(z.string(), z.string()),
    }),
  ),
  size_parser: z.enum(['fastener']).optional(),
  /** When `if.attribute` is one of `if.in`, set or drop attributes that follow from it. */
  implications: z
    .array(
      z.object({
        attribute: z.string(),
        in: z.array(z.string()),
        set: z.record(z.string(), z.string()).default({}),
        drop: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  noise_words: z.array(z.string()).default([]),
  /** Words that never tell two items apart. Any other word that is not read goes to a person. */
  filler_words: z.array(z.string()).default([]),
  /** Words that make an item a special version. An item with one is never matched to a line without it. */
  variant_words: z.array(z.string()).default([]),
  abbreviations: z.record(z.string(), z.string()).default({}),
  /** What a word already says: a nipple is threaded on both ends. The words listed tell nothing more beside it. */
  implied_words: z.record(z.string(), z.array(z.string())).default({}),
  equivalences: z.array(z.tuple([z.string(), z.string()])).default([]),
  uom_synonyms: z.record(z.string(), z.string()).default({}),
});
export type VerticalPackSpec = z.infer<typeof VerticalPackSchema>;
