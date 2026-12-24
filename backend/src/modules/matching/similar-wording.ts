import { wordsOf } from './match-inputs.js';

/**
 * Whether two wordings say the same thing: the same numbers, and the same words apart from their order,
 * plurals, abbreviations and small slips. One word that differs is enough for a no: in 79,604 lines of real
 * city orders, wordings with the same numbers and two words in three in common meant the same item only
 * about one time in four. The word that differs is the colour, the size or the thread.
 */
const SAY_NOTHING = new Set(['a', 'an', 'the', 'of', 'and', 'for', 'with', 'x', '&', '-', 'please', 'need']);

interface Wording {
  /** Everything with a digit in it, which has to be the same to the letter and in the same order: 32 x 34 is not 34 x 32. */
  numbers: string;
  words: string[];
}

function read(text: string): Wording {
  const all = wordsOf(text)
    .flatMap((w) => (/\d/.test(w) ? [w] : w.split(/[-/]/)))
    .map((w) => w.replace(/^[^a-z0-9.#&]+|[^a-z0-9%&#]+$/g, ''))
    .filter((w) => w && !SAY_NOTHING.has(w));
  return {
    numbers: all.filter((w) => /\d/.test(w)).join(' '),
    words: all.filter((w) => !/\d/.test(w)).sort(),
  };
}

/** One letter added, left out or changed. */
function oneSlip(short: string, long: string): boolean {
  if (long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(short.length === long.length ? i + 1 : i) === long.slice(i + 1);
}

function sameWord(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short === long) return true;
  if (long === `${short}s` || long === `${short}es`) return true;
  // sched, schedule. But seam and seamless are opposites.
  if (short.length >= 3 && long.startsWith(short) && !long.endsWith('less')) return true;
  return short.length >= 6 && short[0] === long[0] && oneSlip(short, long);
}

function sameReading(a: Wording, b: Wording): boolean {
  if (a.words.length === 0 || a.words.length !== b.words.length || a.numbers !== b.numbers) return false;
  const left = [...b.words];
  // Equal words first, so that a near one does not take their place.
  const rest = a.words.filter((w) => {
    const at = left.indexOf(w);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return rest.every((w) => {
    const at = left.findIndex((v) => sameWord(w, v));
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

export function sameWords(a: string, b: string): boolean {
  return sameReading(read(a), read(b));
}

/** Looks a wording up among many. Only those with the same numbers are compared word by word. */
export function indexWordings<T extends { raw_text_norm: string }>(known: readonly T[]): (text: string) => T[] {
  const byNumbers = new Map<string, Array<{ reading: Wording; entry: T }>>();
  for (const entry of known) {
    const reading = read(entry.raw_text_norm);
    const same = byNumbers.get(reading.numbers);
    if (same) same.push({ reading, entry });
    else byNumbers.set(reading.numbers, [{ reading, entry }]);
  }
  return (text) => {
    const asked = read(text);
    return (byNumbers.get(asked.numbers) ?? []).filter((k) => sameReading(asked, k.reading)).map((k) => k.entry);
  };
}
