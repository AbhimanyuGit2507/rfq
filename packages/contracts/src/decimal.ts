import { z } from 'zod';

export const DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;

export const DecimalStringSchema = z
  .string()
  .regex(DECIMAL_REGEX, 'Must be a valid decimal string matching ^-?\\d+(\\.\\d+)?$');

/** Digits only, so nothing under zero gets through. */
export const NonNegativeDecimalSchema = z.string().regex(/^\d+(\.\d+)?$/, 'must be zero or more');
export const PositiveDecimalSchema = NonNegativeDecimalSchema.refine((v) => Number(v) > 0, 'must be more than zero');

/** A number typed for a quote, as exact as it is stored. More decimals would change it without a word. */
const typed = (decimals: number) =>
  PositiveDecimalSchema.refine((v) => (v.split('.')[1] ?? '').replace(/0+$/, '').length <= decimals, `${decimals} decimals at most`).refine(
    (v) => Number(v) < 1_000_000_000,
    'must be less than 1,000,000,000',
  );
export const QuantitySchema = typed(4);
export const PriceSchema = typed(6);

export type DecimalString = z.infer<typeof DecimalStringSchema>;

/** Texts are written with the dollar sign of the first market. Elsewhere it is this one. */
export const currencySign = (currency: string | null | undefined): string => (currency === 'GBP' ? '£' : '$');
export const inCurrency = (text: string, currency: string | null | undefined): string =>
  currencySign(currency) === '$' ? text : text.replace(/\$(?=\d)/g, currencySign(currency));
