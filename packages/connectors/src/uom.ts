import { unitCode } from '@cd/contracts';

// "m" is also the abbreviation of metre, so the unit's name decides before its abbreviation.
const METRE = new Set(['meter', 'metre', 'meters', 'metres']);

export interface ErpUnit {
  code: string;
  /** The name the ERP expects back. */
  erpName: string;
  factor: string;
}

export function codeFor(name: string, abbreviation?: string | null): string {
  const n = name.trim().toLowerCase();
  if (METRE.has(n)) return 'METER';
  // "Box of 100" is a box.
  return unitCode(n) ?? unitCode(abbreviation ?? '') ?? unitCode(n.replace(/ of \d+$/, '')) ?? name.trim().toUpperCase();
}

/**
 * Codes are unique within a set. A unit that maps to the base unit's code keeps its own name. Of several boxes
 * none is "the" box: each says how much it holds, and whoever asks for a box is asked which.
 */
export function toErpUnits(set: {
  baseUnit: { name: string; abbreviation?: string | null };
  relatedUnits?: Array<{ name: string; abbreviation?: string | null; conversionRatio: string | number; /** A box, but not what "a box" of this item means. */ isOther?: boolean }> | null;
}): ErpUnit[] {
  const base = { code: codeFor(set.baseUnit.name, set.baseUnit.abbreviation), erpName: set.baseUnit.name, factor: '1' };
  const related = (set.relatedUnits ?? []).map((u) => ({ code: codeFor(u.name, u.abbreviation), erpName: u.name, factor: String(u.conversionRatio), isOther: u.isOther }));
  const taken = new Set([base.code]);
  const codes = related.map(({ isOther, ...u }) => {
    const name = u.erpName.trim().toUpperCase();
    const isOnly = !isOther && related.filter((o) => o.code === u.code).length === 1;
    const wanted = !isOnly ? (/\d/.test(name) ? name : `${name} OF ${u.factor}`) : u.code === base.code ? name : u.code;
    const code = taken.has(wanted) ? `${name} OF ${u.factor}` : wanted;
    taken.add(code);
    return { ...u, code };
  });
  return [base, ...codes];
}
