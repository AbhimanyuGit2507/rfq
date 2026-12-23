import { z } from 'zod';

export const DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;

export const DecimalStringSchema = z
  .string()
  .regex(DECIMAL_REGEX, 'Must be a valid decimal string matching ^-?\\d+(\\.\\d+)?$');

export type DecimalString = z.infer<typeof DecimalStringSchema>;

