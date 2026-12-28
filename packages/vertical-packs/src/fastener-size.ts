import Decimal from 'decimal.js';

/**
 * Fastener size grammar. A size is only read when it is consistent with the thread
 * standards below, which is what tells "2 1/2-13" (two of 1/2-13) from "2-1/2-4".
 * The coarsest of 6 to 14 and 1/4-14 are of screws that cut their own thread.
 */
const NUMBERED_TPI: Record<number, number[]> = {
  0: [80], 1: [64, 72], 2: [56, 64], 3: [48, 56], 4: [40, 48], 5: [40, 44], 6: [32, 40, 20],
  8: [32, 36, 18], 10: [24, 32, 16], 12: [24, 28, 32, 14], 14: [14],
};
const INCH_TPI: Record<string, number[]> = {
  '0.25': [20, 28, 32, 14], '0.3125': [18, 24, 32], '0.375': [16, 24, 32], '0.4375': [14, 20, 28],
  '0.5': [12, 13, 20, 28], '0.5625': [12, 18, 24], '0.625': [11, 12, 18, 24], '0.75': [10, 12, 16, 20],
  '0.875': [9, 14, 20], '1': [8, 12, 14, 20], '1.125': [7, 8, 12, 18], '1.25': [7, 8, 12, 18],
  '1.375': [6, 8, 12, 18], '1.5': [6, 8, 12, 18], '1.625': [8, 12, 18], '1.75': [5, 8, 12], '1.875': [8, 12],
  '2': [4.5, 8, 12], '2.25': [4.5, 8, 12], '2.5': [4, 8, 12], '2.75': [4, 8, 12], '3': [4, 8, 12],
  '3.25': [4, 8, 12], '3.5': [4, 8, 12], '3.75': [4, 8, 12], '4': [4, 8, 12],
};
/** ISO 261 pitches, coarse first. ISO 965: a designation without a pitch means coarse. */
const METRIC_PITCH: Record<string, number[]> = {
  '1.6': [0.35], '2': [0.4], '2.5': [0.45], '3': [0.5], '3.5': [0.6], '4': [0.7], '5': [0.8], '6': [1, 0.75],
  '7': [1], '8': [1.25, 1], '10': [1.5, 1.25, 1], '12': [1.75, 1.5, 1.25], '14': [2, 1.5], '16': [2, 1.5],
  '18': [2.5, 2, 1.5], '20': [2.5, 2, 1.5], '22': [2.5, 2, 1.5], '24': [3, 2], '27': [3, 2], '30': [3.5, 2],
  '33': [3.5, 2], '36': [4, 3], '39': [4, 3], '42': [4.5, 3], '48': [5, 3], '56': [5.5, 4], '64': [6, 4],
};

const FRAC = '\\d+/(?:2|4|8|16|32|64)';
const NUM = `(?:\\d+[- ]+${FRAC}|${FRAC}|\\d*\\.\\d+|\\d+)`;
const START = '(?<![\\w./-])';
const END = '(?![\\w/]|-\\d+/|\\.\\d)';
const BY = '\\s*(?:x|by)\\s*';
const LEN_UNIT = '(?:\\s*(?<unit>"|inch(?:es)?|in|ft|feet|\'|mm)(?![a-z]))?';

const RE_INCH_THREAD = new RegExp(
  `${START}(?<dia>#?\\s?${NUM})"?\\s*-\\s*(?<tpi>4\\.5|\\d{1,2})(?!\\d|/|\\.\\d)(?:\\s*-?\\s*(?:unc|unf|unef|un|nc|nf)\\b)?(?:\\s*-?\\s*[123][ab]\\b)?(?:${BY}(?<len>${NUM})${LEN_UNIT})?`,
  'gi',
);
const RE_METRIC = new RegExp(
  `${START}m(?<dia>\\d+(?:\\.\\d+)?)(?:\\s*(?:x|-)\\s*(?<a>\\d+(?:\\.\\d+)?)(?:\\s*mm)?)?(?:\\s*x\\s*(?<b>\\d+(?:\\.\\d+)?)(?:\\s*mm)?)?${END}`,
  'gi',
);
const RE_PLAIN = new RegExp(
  `${START}(?<dia>#\\s?\\d{1,2}|${NUM})"?${BY}(?<len>${NUM})${LEN_UNIT}`,
  'gi',
);
/** In "4 x 2-3/4" the second number is not the diameter. */
const RE_LONE_DIA = new RegExp(`(?<!\\d["']?\\s*x\\s*)${START}(?<dia>#\\s?\\d{1,2}|(?:[1-4][- ])?${FRAC})"?(?![\\w/-]|\\s*x)`, 'gi');
/** Pipe comes in whole inches, so a nipple of 2 x 6 is written without a mark. */
const RE_NIPPLE = /\b(?:nipples?|nip)\b/i;
/** The standards for hex screws with a fine thread. Which fine thread has to be said. */
const RE_FINE = /\bdin\s?96[01]\b/i;
const RE_STATED_LEN = new RegExp(`${START}(?<len>${NUM})\\s*(?<unit>"|inch(?:es)?|in|ft|feet|'|mm)\\s*(?:long|lg|length)\\b`, 'i');

export function foldSizeText(raw: string): string {
  return raw
    .replace(/(\d)\s*([¼-¾⅐-⅞])/g, '$1 $2')
    .normalize('NFKC')
    .replace(/\u2044/g, '/')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u201c\u201d\u2033]|''/g, '"')
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u00d7*]/g, 'x');
}

export function parseInches(raw: string): Decimal | null {
  const s = raw.trim();
  const mixed = s.match(/^(\d+)[- ]+(\d+)\/(\d+)$/);
  if (mixed) return new Decimal(mixed[1]!).plus(new Decimal(mixed[2]!).div(mixed[3]!));
  const frac = s.match(/^(\d+)\/(\d+)$/);
  // 11/2 is one and a half with its dash left out: five and a half is never written in halves.
  const noDash = s.match(/^([1-9])(\d{1,2})\/(\d+)$/);
  if (noDash && Number(noDash[1]! + noDash[2]!) > Number(noDash[3]) && Number(noDash[2]) < Number(noDash[3])) return new Decimal(noDash[1]!).plus(new Decimal(noDash[2]!).div(noDash[3]!));
  if (frac) return frac[2] === '0' ? null : new Decimal(frac[1]!).div(frac[2]!);
  return /^(\d+(\.\d+)?|\.\d+)$/.test(s) ? new Decimal(s) : null;
}

const numberedDiameter = (n: number) => new Decimal('0.06').plus(new Decimal('0.013').mul(n)).toNumber();

/** Diameter in inches for a written thread size, or null when no standard thread fits. */
function readInchDiameter(rawDia: string, tpi: number): number | null {
  const s = rawDia.replace(/\s+/g, ' ').trim();
  const numbered = s.match(/^#?\s?(\d{1,2})$/);
  if (numbered) {
    const n = Number(numbered[1]);
    if (NUMBERED_TPI[n]?.includes(tpi)) return numberedDiameter(n);
    if (s.startsWith('#')) return null;
  }
  const whole = parseInches(s);
  if (whole && INCH_TPI[whole.toString()]?.includes(tpi)) return whole.toNumber();
  // "24 1/2-13": the leading number is a quantity, not part of the size.
  const tail = s.match(/ (\d+\/\d+)$/);
  const tailDia = tail ? parseInches(tail[1]!) : null;
  return tailDia && INCH_TPI[tailDia.toString()]?.includes(tpi) ? tailDia.toNumber() : null;
}

function readLength(rawLen: string | undefined, unit: string | undefined): number | string | undefined {
  if (!rawLen) return undefined;
  const v = parseInches(rawLen);
  if (!v || v.lte(0)) return undefined;
  const u = unit?.toLowerCase();
  if (u === 'mm') return `${v.toString()} mm`;
  return Number((u === "'" || u === 'ft' || u === 'feet' ? v.mul(12) : v).toFixed(4));
}

export interface FastenerSize {
  diameter?: number | string;
  thread_pitch?: string;
  length?: number | string;
}

export function parseFastenerSize(raw: string): FastenerSize {
  return readFastenerSize(foldSizeText(raw)).size;
}

/** "2 1/2 washer" opens with either a size of 2-1/2 or two of 1/2. */
const isAmbiguousStart = (index: number, dia: string) => index === 0 && /^[1-9]\s+\d+\//.test(dia);

/**
 * The size in folded text, and the text with the size blanked out (same length), so that what was
 * not read can be told from what was.
 */
export function readFastenerSize(text: string): { size: FastenerSize; rest: string } {
  const out: FastenerSize = {};
  let rest = text;
  // A thread class other than the usual 2A/2B is part of the size as written, but nothing checks it.
  const read = (m: RegExpMatchArray) => {
    const kept = m[0].replace(/\b[13][ab]\b/gi, (c) => '\u0001'.repeat(c.length));
    const blank = [...kept].map((c, i) => (c === '\u0001' ? m[0][i]! : ' ')).join('');
    rest = rest.slice(0, m.index) + blank + rest.slice(m.index! + m[0].length);
  };

  for (const m of text.matchAll(RE_INCH_THREAD)) {
    const g = m.groups!;
    const tpi = Number(g.tpi);
    const dia = readInchDiameter(g.dia!, tpi);
    if (dia === null) continue;
    out.diameter = dia;
    out.thread_pitch = `${tpi} tpi`;
    out.length = readLength(g.len, g.unit);
    read(m);
    break;
  }

  if (out.diameter === undefined) {
    for (const m of text.matchAll(RE_METRIC)) {
      const g = m.groups!;
      const pitches = METRIC_PITCH[String(Number(g.dia))];
      if (!pitches) continue;
      const a = g.a === undefined ? undefined : Number(g.a);
      const b = g.b === undefined ? undefined : Number(g.b);
      const aIsPitch = a !== undefined && (b !== undefined || pitches.includes(a));
      const len = b ?? (aIsPitch ? undefined : a);
      out.diameter = `${Number(g.dia)} mm`;
      if (aIsPitch || !RE_FINE.test(text)) out.thread_pitch = `${aIsPitch ? a : pitches[0]} mm`;
      if (len !== undefined) out.length = `${len} mm`;
      read(m);
      break;
    }
  }

  if (out.diameter === undefined) {
    for (const m of text.matchAll(RE_PLAIN)) {
      const g = m.groups!;
      const num = g.dia!.match(/^#\s?(\d+)$/);
      const dia = num
        ? NUMBERED_TPI[Number(num[1])] || Number(num[1]) === 14
          ? numberedDiameter(Number(num[1]))
          : null
        : (parseInches(g.dia!.replace(/^\d{2,}[ ]+/, ''))?.toNumber() ?? null);
      if (dia === null || dia > 4 || isAmbiguousStart(m.index, g.dia!) || (!num && !g.dia!.includes('/') && !/["']/.test(m[0]) && !RE_NIPPLE.test(text))) continue;
      out.diameter = dia;
      out.length = readLength(g.len, g.unit);
      read(m);
      break;
    }
  }

  if (out.diameter === undefined) {
    const lone = [...text.matchAll(RE_LONE_DIA)];
    if (lone.length === 1 && !isAmbiguousStart(lone[0]!.index, lone[0]!.groups!.dia!)) {
      const raw1 = lone[0]!.groups!.dia!;
      const num = raw1.match(/^#\s?(\d+)$/);
      const dia = num ? numberedDiameter(Number(num[1])) : parseInches(raw1)?.toNumber();
      if (dia !== undefined && dia <= 4) {
        out.diameter = dia;
        read(lone[0]!);
      }
    }
  }

  if (out.length === undefined) {
    const stated = RE_STATED_LEN.exec(text);
    if (stated) {
      out.length = readLength(stated.groups!.len, stated.groups!.unit);
      read(stated);
    }
  }
  return { size: Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)), rest };
}
