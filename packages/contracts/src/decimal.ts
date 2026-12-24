import { z } from 'zod';

export const DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;

export const DecimalStringSchema = z
  .string()
  .regex(DECIMAL_REGEX, 'Must be a valid decimal string matching ^-?\\d+(\\.\\d+)?$');

/** Digits only, so nothing under zero gets through. */
export const NonNegativeDecimalSchema = z.string().regex(/^\d+(\.\d+)?$/, 'Must be zero or more');
export const PositiveDecimalSchema = NonNegativeDecimalSchema.refine((v) => Number(v) > 0, 'Must be more than zero');

export type DecimalString = z.infer<typeof DecimalStringSchema>;

