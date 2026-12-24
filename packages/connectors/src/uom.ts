/** The unit names ERPs use with their abbreviations, mapped to the unit codes the pricing engine uses. */
const CODES: Record<string, string> = {
  ea: 'EA', each: 'EA', pc: 'EA', pcs: 'EA', piece: 'EA', pieces: 'EA', unit: 'EA', units: 'EA',
  bx: 'BX', box: 'BX', boxes: 'BX',
  cs: 'CS', case: 'CS', cases: 'CS',
  ct: 'CT', ctn: 'CT', carton: 'CT',
  pk: 'PK', pkg: 'PK', pack: 'PK', package: 'PK',
  bg: 'BG', bag: 'BG',
  rl: 'RL', roll: 'RL',
  c: 'C', hundred: 'C', 'per hundred': 'C', 'per 100': 'C',
  m: 'M', thousand: 'M', 'per thousand': 'M', 'per 1000': 'M',
  ft: 'FT', foot: 'FT', feet: 'FT', lf: 'FT', 'linear foot': 'FT',
  lb: 'LB', lbs: 'LB', pound: 'LB', pounds: 'LB',
  dz: 'DZ', doz: 'DZ', dozen: 'DZ', dozens: 'DZ',
  pr: 'PR', pair: 'PR',
  gal: 'GAL', gallon: 'GAL',
};
// "m" is also the abbreviation of metre, so the unit's name decides before its abbreviation.
const METRE = new Set(['meter', 'metre', 'meters', 'metres']);

export interface ErpUnit {
  code: string;
  /** The name the ERP expects back. */
  erpName: string;
  factor: string;
}

function codeFor(name: string, abbreviation: string | null | undefined): string {
  const n = name.trim().toLowerCase();
  if (METRE.has(n)) return 'METER';
  return CODES[n] ?? CODES[(abbreviation ?? '').trim().toLowerCase()] ?? name.trim().toUpperCase();
}

/** Codes are unique within a set: a second unit that maps to a taken code keeps its own name. */
export function toErpUnits(set: {
  baseUnit: { name: string; abbreviation?: string | null };
  relatedUnits?: Array<{ name: string; abbreviation?: string | null; conversionRatio: string | number }> | null;
}): ErpUnit[] {
  const raw = [
    { ...set.baseUnit, factor: '1' },
    ...(set.relatedUnits ?? []).map((u) => ({ ...u, factor: String(u.conversionRatio) })),
  ];
  const taken = new Set<string>();
  return raw.map((u) => {
    let code = codeFor(u.name, u.abbreviation);
    if (taken.has(code)) code = u.name.trim().toUpperCase();
    taken.add(code);
    return { code, erpName: u.name, factor: u.factor };
  });
}
