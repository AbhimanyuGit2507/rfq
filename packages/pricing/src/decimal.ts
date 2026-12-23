import DecimalBase from 'decimal.js';

export const Decimal = DecimalBase.clone({
  precision: 28,
  rounding: DecimalBase.ROUND_HALF_UP,
});

export function dec(value: string | number | DecimalBase): InstanceType<typeof Decimal> {
  return new Decimal(value);
}

export function roundHalfUp(value: InstanceType<typeof Decimal>, dp: number): string {
  return value.toDecimalPlaces(dp, DecimalBase.ROUND_HALF_UP).toFixed(dp);
}

