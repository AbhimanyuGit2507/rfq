import { unitCode } from '@cd/contracts';
import { dec } from '@cd/pricing';

/** Nobody orders this many of anything. It is a part number or a phone number in the wrong place. */
const TOO_MANY = 1_000_000_000;

const GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const PLAIN = /^\d+(?:\.\d+)?$/;

const usable = (digits: string) => (Number(digits) < TOO_MANY ? digits : null);

/** A cell of a quantity column: "24", "1,200", "24ea". Null when it can be read in two ways, as "12,50" can. */
export function readQuantity(cell: string): { qty: string | null; unit: string | null } {
  const [, number, unit] = cell.trim().match(/^([\d.,]+)\s*(?:([a-zA-Z]+)\.?)?$/) ?? [];
  if (!number || !(GROUPED.test(number) || PLAIN.test(number))) return { qty: null, unit: unit ?? null };
  return { qty: usable(number.replaceAll(',', '')), unit: unit ?? null };
}

/** Ten thousand, written 10k. With an M it may be thousands or millions, so that is left as the unit it looks like. */
const THOUSANDS = /^(\d+(?:\.\d+)?)\s*k\b\s*([a-z]*)\.?$/i;

/**
 * The quantity and unit of a table row, from the quantity cell and the unit's own column if there is one.
 * "5M" beside "EA" is 5,000 to one buyer and a mistake to another, so then the quantity is null: a person reads it.
 */
export function orderedQuantity(cell: string, unitColumn: string): { qty: string | null; unit: string | null } {
  const column = unitColumn.trim() || null;
  const [, count, after] = cell.trim().match(THOUSANDS) ?? [];
  const read = count ? { qty: usable(dec(count).mul(1000).toFixed()), unit: after || null } : readQuantity(cell);
  if (!column) return read;
  const code = (unit: string) => (unitCode(unit) ?? unit).toUpperCase();
  const alike = read.unit ? code(read.unit) === code(column) : !count || !COUNTED_IN.has(code(column));
  return { qty: alike ? read.qty : null, unit: column };
}

/** 10k of these could be 10,000 of them, or 10,000 pieces. */
const COUNTED_IN = new Set(['C', 'M']);

/** The numbers in a text as they are written, a longer one in one piece: 1,200 and 2.5 and 1.200.000. */
const NUMBERS = /\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+(?:\.\d+)+|\d+/g;

/**
 * The quantity the model read, or null when the line says otherwise: a 5 taken out of "2.5" is not what
 * the buyer wrote. A quantity in words or in "10k" has no number to compare with, so it is kept.
 */
export function sureQuantity(qty: string | null, line: string): string | null {
  if (qty === null) return null;
  const amount = Number(qty);
  const written = line.match(NUMBERS) ?? [];
  const wholeNumber = written.some((n) => Number(n.replaceAll(',', '')) === amount);
  const pieceOfOne = written.some((n) => n.split(/[.,]/).some((piece) => Number(piece) === amount));
  return !wholeNumber && pieceOfOne ? null : usable(qty);
}
