/** The unit names buyers and ERPs use with their abbreviations, mapped to the unit codes the pricing engine uses. */
const CODES: Record<string, string> = {
  ea: 'EA', each: 'EA', pc: 'EA', pcs: 'EA', piece: 'EA', pieces: 'EA', unit: 'EA', units: 'EA',
  bx: 'BX', box: 'BX', boxes: 'BX',
  cs: 'CS', case: 'CS', cases: 'CS',
  ct: 'CT', ctn: 'CT', carton: 'CT',
  pk: 'PK', pkg: 'PK', pack: 'PK', package: 'PK',
  bg: 'BG', bag: 'BG',
  rl: 'RL', roll: 'RL',
  c: 'C', hundred: 'C', 'per hundred': 'C', 'per 100': 'C', cpc: 'C',
  m: 'M', thousand: 'M', 'per thousand': 'M', 'per 1000': 'M', mpc: 'M',
  ft: 'FT', foot: 'FT', feet: 'FT', lf: 'FT', 'linear foot': 'FT',
  lb: 'LB', lbs: 'LB', pound: 'LB', pounds: 'LB',
  dz: 'DZ', doz: 'DZ', dozen: 'DZ', dozens: 'DZ',
  pr: 'PR', pair: 'PR',
  gal: 'GAL', gallon: 'GAL',
};

/** The code of a unit however it is written: "Pairs", "ft." and "gal (US)" are the pair, the foot and the gallon. */
export function unitCode(name: string): string | undefined {
  const n = name.trim().toLowerCase();
  const plain = n.replace(/\s*\(us\)$/, '').replace(/\.$/, '');
  const one = plain.length > 3 ? plain.replace(/s$/, '') : plain;
  return CODES[n] ?? CODES[plain] ?? CODES[one];
}

/** Whether two names mean one unit: "EACH" and "pcs" do, "BX" and "CS" do not. */
export function sameUnit(a: string, b: string): boolean {
  const [x, y] = [a.trim().toUpperCase(), b.trim().toUpperCase()];
  return x === y || (unitCode(x) !== undefined && unitCode(x) === unitCode(y));
}
