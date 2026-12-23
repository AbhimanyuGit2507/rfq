/** Exact arithmetic on the decimal strings QuickBooks returns. Never uses floating point. */
interface Scaled {
  int: bigint;
  scale: number;
}

function parse(value: string): Scaled {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new Error(`Not a decimal number: ${value}`);
  const frac = m[3] ?? '';
  const int = BigInt(m[2]! + frac);
  return { int: m[1] ? -int : int, scale: frac.length };
}

function format({ int, scale }: Scaled): string {
  const neg = int < 0n;
  const digits = (neg ? -int : int).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const frac = scale > 0 ? `.${digits.slice(digits.length - scale)}` : '';
  return `${neg ? '-' : ''}${whole}${frac}`;
}

function round(v: Scaled, dp: number): Scaled {
  if (v.scale <= dp) return { int: v.int * 10n ** BigInt(dp - v.scale), scale: dp };
  const div = 10n ** BigInt(v.scale - dp);
  const abs = v.int < 0n ? -v.int : v.int;
  const up = (abs + div / 2n) / div;
  return { int: v.int < 0n ? -up : up, scale: dp };
}

export function trimZeros(value: string): string {
  const v = parse(value);
  while (v.scale > 0 && v.int % 10n === 0n) {
    v.int /= 10n;
    v.scale -= 1;
  }
  return format(v);
}

export function decimalPlaces(value: string): number {
  return parse(trimZeros(value)).scale;
}

export function subtract(a: string, b: string): string {
  const x = parse(a);
  const y = parse(b);
  const scale = Math.max(x.scale, y.scale);
  return trimZeros(format({ int: round(x, scale).int - round(y, scale).int, scale }));
}

/** a x b, rounded half up. */
export function multiply(a: string, b: string, dp: number): string {
  const x = parse(a);
  const y = parse(b);
  return format(round({ int: x.int * y.int, scale: x.scale + y.scale }, dp));
}

/** `value` changed by `pct` percent ("-10" takes 10% off), to the 5 decimals a QuickBooks rate holds. */
export function applyPercent(value: string, pct: string): string {
  const p = parse(pct);
  const factor = format({ int: 100n * 10n ** BigInt(p.scale) + p.int, scale: p.scale + 2 });
  return trimZeros(multiply(value, factor, 5));
}
