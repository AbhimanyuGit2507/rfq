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
    /** One value that stands for several, on the item's side: a 304/304L flange is both. */
    covers: z.record(z.string(), z.array(z.string())).optional(),
    /** Two different values belong together, as on a fitting that is threaded on one side and glued on the other. */
    combine: z.boolean().optional(),
    /** Values that do not count beside another one: a pipe cap is a cap. A pipe with a cap is two things. */
    weak: z.array(z.string()).optional(),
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
  /** Pieces of the patterns below, written there as <<name>>. */
  patterns: z.record(z.string(), z.string()).default({}),
  /** Read in this order. The first one that finds something about an attribute decides it. */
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
        /** And only when each of these is one of the values given. */
        and: z.record(z.string(), z.array(z.string())).default({}),
        set: z.record(z.string(), z.string()).default({}),
        drop: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  /**
   * What the trade writes short, and what it says in full: "S/S" is stainless, "YZ8" yellow zinc and grade 8.
   * Patterns, used in this order before anything else is read. What a word says is only written here if it
   * can mean nothing else beside it, and how something is packed or priced stays as written, for a person.
   */
  shorthand: z.array(z.tuple([z.string(), z.string()])).default([]),
  noise_words: z.array(z.string()).default([]),
  /** Words that never tell two items apart. Any other word that is not read goes to a person. */
  filler_words: z.array(z.string()).default([]),
  /** Words that make an item a special version. An item with one is never matched to a line without it. */
  variant_words: z.array(z.string()).default([]),
  /** A number in an item name that nobody has read may be its class or its rating, so it is asked about. */
  numbers_matter: z.boolean().default(false),
  /** So many equal sizes are written as one: a tee of 2 x 2 x 2 is a tee of 2. Fewer always are. */
  equal_sizes_are_one: z.number().int().min(1).default(3),
  /** Finds a whole number at the start of an item name that is its size. In a buyer's line it could be a quantity. */
  size_starts_name: z.string().optional(),
  abbreviations: z.record(z.string(), z.string()).default({}),
  /** What a word already says: a nipple is threaded on both ends. The words listed tell nothing more beside it. */
  implied_words: z.record(z.string(), z.array(z.string())).default({}),
  /** Words are compared as `generalWords` writes them: plurals, units and sizes in one spelling. */
  any_product: z.boolean().default(false),
  equivalences: z.array(z.tuple([z.string(), z.string()])).default([]),
  uom_synonyms: z.record(z.string(), z.string()).default({}),
});
export type VerticalPackSpec = z.infer<typeof VerticalPackSchema>;
