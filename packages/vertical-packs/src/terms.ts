/**
 * Wordings that mean the same: a zerk is a grease fitting. A shared list knows what the trades agree on, and each
 * company adds its own. A short form with two meanings, such as "ph", proves nothing and is only searched for.
 */
import { contradict, generalWords, isUnit, split } from './general.js';

export interface TermGroup {
  /** The usual name first. */
  wordings: readonly string[];
  /** Entered by the company itself. It comes before what the shared list says about the same wording. */
  own?: boolean;
}

export interface TermPair {
  /** The buyer's words, and the words on the item that mean the same. */
  from: string[];
  to: string[];
  /** The company itself says so. What only the shared list says is no proof by itself. */
  own: boolean;
}

export interface Terms {
  size: number;
  /** What the buyer wrote and the item says in other words, the longest wording first. */
  between(line: string, itemTexts: readonly (string | null | undefined)[]): TermPair[];
  /** Whether both are wordings of one entry. */
  same(a: string, b: string): boolean;
  /** The words of the line that stand in it as a name of more than one word. */
  named(line: string): string[];
  /** How many entries this wording stands for. More than one proves nothing. */
  meanings(wording: string): number;
  /** The words of every other way to say something in the line, to search with. */
  alsoCalled(line: string): string[];
  /** The entries that speak of something in the line, as text: "zerk = grease fitting". */
  about(line: string): string[];
}

/** Words of the longest wording, and how far it can reach with what stands between them. */
const LONGEST = 6;
const REACH = 9;
const TOLD = 8;
const MOST_WORDINGS = 20;
/** As much of a text as `generalWords` looks at. */
const READ = 600;

/** "Trash can with liner" is no trash can liner, and "tire and tube" no tire tube. What stands between two things stays there. */
const APART = '|';
const JOINED = '~';
const BETWEEN = new RegExp(
  [
    // A comma, a bracket, a dash with space around it
    '(?<apart>(?<!\\d),|,(?!\\d)|[;()|\\n\\t]|(?<=\\s)[-\u2013\u2014](?=\\s+\\D))',
    // w/ liner, w/liner, but not w/o or w/g
    '(?<![\\w/])w/(?=\\s|[a-z]{3})',
    '\\b(?:with|and|for|or|to|of|at|by|per|on|as)\\b',
    // A size in inches is no "in"
    '(?<![\\d"]\\s{0,2}-?)\\bin\\b',
    '&|(?<!\\d)\\+|\\+(?!\\d)|(?<=[a-z]{2})/(?=[a-z]{2})|(?<=\\s)/(?=\\s)',
  ].join('|'),
  'gi',
);

/** One request compares each line with the same items, so their words are kept for a while. */
const KEPT_TEXTS = 20_000;
const kept = new Map<string, readonly string[]>();

/** The words of a text, with a mark where something stands between them. */
function marked(text: string): readonly string[] {
  const all = text.slice(0, READ);
  const known = kept.get(all);
  if (known) return known;
  const words = readMarked(all);
  if (kept.size >= KEPT_TEXTS) kept.clear();
  kept.set(all, words);
  return words;
}

function readMarked(all: string): string[] {
  const out: string[] = [];
  const mark = (m: string) => {
    if (out.length === 0) return;
    const last = out.at(-1)!;
    if (last !== APART && last !== JOINED) out.push(m);
    else if (m === APART) out[out.length - 1] = m;
  };
  let from = 0;
  for (const m of all.matchAll(BETWEEN)) {
    out.push(...generalWords(all.slice(from, m.index)));
    mark(m.groups!.apart ? APART : JOINED);
    from = m.index + m[0].length;
  }
  out.push(...generalWords(all.slice(from)));
  while (out.at(-1) === APART || out.at(-1) === JOINED) out.pop();
  return out;
}
const isWord = (w: string) => w !== APART && w !== JOINED;

/** One letter or a bare figure is on nearly everything. */
const saysSomething = (words: readonly string[]) => words.length <= LONGEST && words.join('').length > 1 && words.some((w) => /\p{L}/u.test(w));

/**
 * "A/T tire" is read as "tire", and "S hook" as "small hook": what tells it apart is lost, and every tire would be one.
 * "Type B tube" and "full size pan" may lose a word, as enough is left.
 */
function losesWords(text: string): boolean {
  const parts = text.toLowerCase().replace(/(?<=\d)["']?\s?x\s?(?=\d)/g, ' ').replace(BETWEEN, ' ').split(/[\s-]+/).filter((p) => /[a-z\d]/.test(p));
  if (parts.length < 2) return generalWords(text).length === 0;
  const words = generalWords(text);
  const mayGo = (p: string) => p === 'the' || p === 'in' || (p === 'x' && words.some((w) => /^\d?x-/.test(w))) || (words.length > 1 && /^(?:type|style|size)$/.test(p));
  return parts.some((p) => (/^[sml]\.?$/.test(p) && parts.length > 1) || (generalWords(p).length === 0 && !mayGo(p)));
}

/** Why these cannot be an entry, in words for whoever entered them, or null. */
export function problemWithTerm(wordings: readonly string[]): string | null {
  if (wordings.length > MOST_WORDINGS) return `An entry can have ${MOST_WORDINGS} wordings, this one has ${wordings.length}`;
  const read = wordings.map((text) => ({ text, words: generalWords(text) }));
  const empty = read.find((r) => !saysSomething(r.words));
  if (empty) return empty.words.length > LONGEST ? `“${empty.text}” is longer than ${LONGEST} words` : `“${empty.text}” is too short to tell items apart`;
  const lost = read.find((r) => losesWords(r.text));
  if (lost) return `Only “${lost.words.join(' ')}” would count in “${lost.text}”, which is too little to tell items apart`;
  // Red is never blue, whoever entered it.
  const other = read.find((r) => contradict(read[0]!.words, r.words));
  if (other) return `“${read[0]!.text}” and “${other.text}” are two different things`;
  return new Set(read.map((r) => r.words.join(' '))).size > 1 ? null : 'Enter at least two wordings that differ in more than spelling';
}

interface Wording {
  text: string;
  /** The key it is found by, and its words alone. */
  key: string;
  words: string[];
  own: boolean;
}

/**
 * A company's entry that starts with a name of the shared list adds to that shared entry: "zerk = zirk" makes a zirk a
 * grease fitting too. Any other entry of theirs stands by itself, and comes before the shared ones.
 */
function joined(groups: readonly TermGroup[]): Array<{ own: boolean; wordings: Wording[] }> {
  const read = (g: TermGroup): Wording[] => g.wordings.map((text) => ({ text, key: marked(text).join(' '), words: generalWords(text), own: g.own === true }));
  const shared = groups.filter((g) => !g.own).map(read);
  const sharedWith = new Map<string, Wording[][]>();
  for (const g of shared) for (const k of new Set(g.map((w) => w.key))) sharedWith.set(k, [...(sharedWith.get(k) ?? []), g]);
  const own = new Map<Wording[] | string, Wording[]>();
  for (const g of groups.filter((g) => g.own).map(read)) {
    const name = g[0]?.key ?? '';
    const same = sharedWith.get(name) ?? [];
    const to = same.length === 1 ? same[0]! : name;
    own.set(to, [...(own.get(to) ?? (typeof to === 'string' ? [] : to)), ...g]);
  }
  return [...shared.map((wordings) => ({ own: false, wordings })), ...Array.from(own.values(), (wordings) => ({ own: true, wordings }))];
}

export function readTerms(groups: readonly TermGroup[]): Terms {
  const entries = joined(groups)
    .map((g) => ({ ...g, wordings: g.wordings.filter((w) => saysSomething(w.words) && !losesWords(w.text) && !contradict(g.wordings[0]!.words, w.words)) }))
    .filter((g) => new Set(g.wordings.map((w) => w.key)).size > 1);

  const byWording = new Map<string, Map<number, boolean>>();
  entries.forEach((g, i) => {
    for (const { key, own } of g.wordings) {
      const at = byWording.get(key) ?? new Map<number, boolean>();
      byWording.set(key, at.set(i, own || at.get(i) === true));
    }
  });
  const meaningsOf = (key: string): number[] => {
    const all = [...(byWording.get(key)?.keys() ?? [])];
    const own = all.filter((i) => entries[i]!.own);
    return own.length > 0 ? own : all;
  };

  interface Found {
    words: string[];
    group: number;
    own: boolean;
    /** False for a wording with two meanings. */
    sure: boolean;
  }
  const find = (key: string, words: string[]): Found[] => {
    const groups = meaningsOf(key);
    return groups.map((group) => ({ words, group, own: byWording.get(key)!.get(group)!, sure: groups.length === 1 }));
  };
  const inText = (text: string): Found[] => {
    const all = marked(text);
    const found: Found[] = [];
    for (let length = Math.min(REACH, all.length); length > 0; length--) {
      for (let at = 0; at + length <= all.length; at++) {
        const part = all.slice(at, at + length);
        if (isWord(part[0]!) && isWord(part.at(-1)!)) found.push(...find(part.join(' '), part.filter(isWord)));
      }
    }
    return found;
  };
  /** "FITTING, GREASE": item lists put the main word first. Without the comma, "VALVE BALL" may be the ball of a valve. */
  const mainWordFirst = (text: string): Found[] => {
    const all = marked(text);
    return all.flatMap((w, at) => {
      if (!isWord(w) || all[at + 1] !== APART || (at > 0 && all[at - 1] !== APART)) return [];
      const found: Found[] = [];
      for (let end = Math.min(all.length, at + 2 + LONGEST); end > at + 2; end--) {
        const part = [...all.slice(at + 2, end), w];
        if (part.every(isWord)) found.push(...find(part.join(' '), part));
      }
      return found;
    });
  };

  return {
    size: entries.length,
    between(line, itemTexts) {
      const wanted = inText(line).filter((f) => f.sure);
      if (wanted.length === 0) return [];
      const onItem = itemTexts.flatMap((text) => (text ? [...inText(text), ...mainWordFirst(text)] : [])).filter((f) => f.sure);
      return wanted.flatMap(({ words: from, group, own }) => {
        const to = onItem.find((f) => f.group === group && f.words.join(' ') !== from.join(' '));
        return to ? [{ from, to: to.words, own: own || to.own }] : [];
      });
    },
    same(a, b) {
      const [x, y] = [a, b].map((text) => meaningsOf(marked(text).join(' ')));
      return x!.length === 1 && y!.length === 1 && x![0] === y![0];
    },
    named: (line) => [...new Set(inText(line).flatMap((f) => (f.words.length > 1 ? f.words : [])))],
    meanings: (wording) => meaningsOf(marked(wording).join(' ')).length,
    alsoCalled(line) {
      const asked = generalWords(line);
      return [...new Set(inText(line).flatMap((f) => entries[f.group]!.wordings.flatMap((w) => w.words)))].filter((w) => !asked.includes(w));
    },
    about(line) {
      const lines = inText(line).map((f) => {
        const said = f.words.join(' ');
        const others = entries[f.group]!.wordings.filter((w) => w.words.join(' ') !== said).map((w) => w.text);
        return `${said} = ${others.slice(0, 4).join(', ')}`;
      });
      return [...new Set(lines)].slice(0, TOLD);
    },
  };
}

const TWO_THINGS = /(?<![\w/])w\/(?=\s|[a-z]{3})|\b(?:with|and|for|of|plus)\b|&|(?<!\d)\+|\+(?!\d)/gi;

/**
 * "Knife and blade" where the item is a knife blade: every word is there, and it is another thing. The two words with
 * what stood between them, or null.
 */
export function madeOne(line: string, itemTexts: readonly (string | null | undefined)[], terms?: Terms): string | null {
  const text = line.slice(0, READ);
  const parts = text.split(TWO_THINGS).map(generalWords);
  if (parts.length < 2) return null;
  const between = [...text.matchAll(TWO_THINGS)].map((m) => m[0].toLowerCase());
  const items = itemTexts.map((t) => marked(t ?? ''));
  const name = (w: string | undefined): w is string => w !== undefined && /^\p{L}{2,}$/u.test(w) && !isUnit(w);
  for (let i = 0; i + 1 < parts.length; i++) {
    const [a, b] = [parts[i]!.at(-1), parts[i + 1]![0]];
    if (!name(a) || !name(b) || a === b) continue;
    const isB = (w: string | undefined) => w === b || (w !== undefined && isWord(w) && terms?.same(w, b) === true);
    // "Bucket for a mop" is a mop bucket. "Mop with a bucket" is none, whatever else the name of the bucket says.
    const near = between[i] === 'for' || between[i] === 'of' ? 1 : LONGEST;
    let together = false;
    for (const words of items) {
      for (let at = words.indexOf(a); at >= 0; at = words.indexOf(a, at + 1)) {
        const after = words.slice(at + 1, at + 1 + near);
        const end = after.findIndex((w) => !isWord(w));
        if (end >= 0 && isB(after[end + 1] ?? words[at + 2])) return null;
        together ||= (end < 0 ? after : after.slice(0, end)).some(isB);
      }
    }
    if (together) return `${a} and ${b}`;
  }
  return null;
}

/** The words of the line left over when what each pair used of the item is used up: "tape gun with tape" on a tape gun. */
export function usedTwice(asked: readonly string[], onItem: readonly string[], pairs: readonly Pick<TermPair, 'from' | 'to'>[]): string[] {
  let [line, item] = [asked, onItem];
  for (const { from, to } of pairs) [line, item] = [split(line, from).missing, split(item, to).missing];
  const { missing } = split(line, item);
  return missing.filter((w) => pairs.some((p) => p.to.includes(w)));
}

/** The words of a line that an item says neither the same way nor in words that mean the same. */
export function notOnItem(line: string, itemTexts: readonly (string | null | undefined)[], terms: Terms): string[] {
  let { missing } = split(generalWords(line), itemTexts.flatMap((t) => generalWords(t ?? '')));
  if (missing.length === 0) return missing;
  const used: TermPair[] = [];
  for (const pair of terms.between(line, itemTexts)) {
    if (!pair.from.some((w) => missing.includes(w))) continue;
    used.push(pair);
    missing = split(missing, pair.from).missing;
  }
  return missing.length > 0 ? missing : usedTwice(generalWords(line), itemTexts.flatMap((t) => generalWords(t ?? '')), used);
}
