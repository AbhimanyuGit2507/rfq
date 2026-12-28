import crypto from 'node:crypto';
import { wordsOf } from '../matching/match-inputs.js';

/**
 * Learns from the lines a company has quoted which item its buyers mean (ADR-048). It looks up the past lines
 * most like the new one and lets them vote. There is nothing to train ahead of time, so a line that is
 * deleted is gone from the next answer, and every answer can be shown with the lines it rests on.
 */

/** A line that was asked for, and the item the company quoted for it. */
export interface Example {
  text: string;
  itemId: string;
  customerId: string | null;
  /** Whom the line names when that is nobody in the customer list. */
  named?: string | null;
  /** When it was quoted, as a number that only has to grow. */
  at: number;
  /** Lines of one quote are often alike, so none of them may vote on another. */
  quote: string;
  /** False where the answer was the learner's own and nobody changed it. That is not one more vote for it. */
  counts: boolean;
}

export interface Guess {
  itemId: string;
  /** From 0 to 1. What it is worth is measured on the company's own lines, see `prove`. */
  sureness: number;
  /** The past line most like this one that got this item. */
  like: string;
  /** How many past lines voted for it. */
  votes: number;
  /** It rests on lines of the same customer. */
  own: boolean;
  /** The very same words were quoted before. New wording is judged apart, because it is harder. */
  repeat: boolean;
}

/** How many past lines vote. */
const VOTERS = 15;
/** A past line of the same customer counts this much more. */
const OWN = 2;
/** The most lines kept in memory for one company, the latest ones. */
export const MOST_EXAMPLES = 30_000;

/** Its words, and each pair of words that stand together. */
function terms(text: string): string[] {
  const words = wordsOf(text).map((w) => w.replace(/^[^a-z0-9.#]+|[^a-z0-9%#]+$/g, '')).filter(Boolean).slice(0, 80);
  return [...new Set([...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)])];
}

/** Everything with a digit, whatever its order. One that differs is another size or another model. */
export const numbersOf = (text: string): string =>
  wordsOf(text)
    .filter((w) => /\d/.test(w))
    .sort()
    .join(' ');

const keyOf = (text: string) => wordsOf(text).join(' ');

export class Learner {
  private readonly at = new Map<string, { docs: number[]; weights: number[]; rarity: number }>();
  private readonly numbers: string[] = [];
  private readonly keys: string[] = [];

  private unseen = 1;

  private constructor(private readonly examples: readonly Example[]) {}

  /** `examples` with the oldest first. `pause` is called after each line, to let other work go on. */
  static async from(examples: readonly Example[], pause: () => Promise<void> = async () => {}): Promise<Learner> {
    const made = new Learner(examples);
    const read: string[][] = [];
    const seen = new Map<string, number>();
    for (const e of examples) {
      const words = e.counts ? terms(e.text) : [];
      read.push(words);
      made.numbers.push(numbersOf(e.text));
      made.keys.push(keyOf(e.text));
      for (const w of words) seen.set(w, (seen.get(w) ?? 0) + 1);
      await pause();
    }
    const taught = read.filter((r) => r.length > 0).length;
    made.unseen = Math.log(1 + taught) + 1;
    for (const [doc, words] of read.entries()) {
      const rarity = words.map((w) => Math.log((1 + taught) / (1 + seen.get(w)!)) + 1);
      const length = Math.sqrt(rarity.reduce((sum, r) => sum + r ** 2, 0));
      words.forEach((w, k) => {
        const entry = made.at.get(w) ?? { docs: [], weights: [], rarity: rarity[k]! };
        entry.docs.push(doc);
        entry.weights.push(rarity[k]! / length);
        made.at.set(w, entry);
      });
      await pause();
    }
    return made;
  }

  /** What this line most likely means. With `asIf`, only what was known before then counts. */
  guess(text: string, customerId: string | null, asIf?: { at: number; quote: string }): Guess | null {
    const words = terms(text);
    // A word never seen before is weighed as the rarest, so a line full of them is like nothing.
    const length = Math.sqrt(words.reduce((sum, w) => sum + (this.at.get(w)?.rarity ?? this.unseen) ** 2, 0));
    const likeness = new Map<number, number>();
    for (const w of words) {
      const entry = this.at.get(w);
      if (!entry) continue;
      const own = entry.rarity / length;
      for (let i = 0; i < entry.docs.length; i++) likeness.set(entry.docs[i]!, (likeness.get(entry.docs[i]!) ?? 0) + own * entry.weights[i]!);
    }
    // The most alike vote, those of the same customer before others, and of equals the latest: what is meant can change.
    const nearest: Array<{ doc: number; like: number; weight: number; own: boolean }> = [];
    const isBefore = (a: { doc: number; weight: number }, b: { doc: number; weight: number }) =>
      Math.abs(a.weight - b.weight) > 1e-9 ? a.weight > b.weight : a.doc > b.doc;
    for (const [doc, like] of likeness) {
      const e = this.examples[doc]!;
      const own = customerId !== null && e.customerId === customerId;
      const near = { doc, like, own, weight: like ** 3 * (own ? OWN : 1) };
      if (nearest.length === VOTERS && !isBefore(near, nearest[VOTERS - 1]!)) continue;
      if (asIf && (e.at >= asIf.at || e.quote === asIf.quote)) continue;
      let i = nearest.length;
      while (i > 0 && isBefore(near, nearest[i - 1]!)) i--;
      nearest.splice(i, 0, near);
      if (nearest.length > VOTERS) nearest.pop();
    }
    if (nearest.length === 0) return null;

    const numbers = numbersOf(text);
    const votes = new Map<string, { weight: number; best: number; doc: number; n: number; sameNumbers: boolean; own: boolean; from: Set<string>; docs: number[] }>();
    let all = 0;
    for (const { doc, like, weight, own } of nearest) {
      const e = this.examples[doc]!;
      all += weight;
      const v = votes.get(e.itemId) ?? { weight: 0, best: like, doc, n: 0, sameNumbers: false, own: false, from: new Set(), docs: [] };
      v.weight += weight;
      v.n += 1;
      v.sameNumbers ||= this.numbers[doc] === numbers;
      v.own ||= own;
      // Where nobody is named, each quote counts as somebody else.
      v.from.add(e.customerId ?? e.named ?? `quote ${e.quote}`);
      v.docs.push(doc);
      votes.set(e.itemId, v);
    }
    const [itemId, won] = [...votes].reduce((a, b) => (b[1].weight > a[1].weight ? b : a));
    const same = keyOf(text);
    const repeat = won.docs.some((d) => this.keys[d] === same);
    // Not with another size, not with a word that none of those lines had, and not because one other customer once meant it.
    const said = new Set(won.docs.flatMap((d) => this.keys[d]!.split(' ')));
    const allowed = won.sameNumbers && same.split(' ').every((w) => said.has(w)) && (won.own || won.from.size > 1);
    return { itemId, sureness: allowed ? (won.weight / all) * won.best : 0, like: this.examples[won.doc]!.text, votes: won.n, own: won.own, repeat };
  }
}

/** The lowest share that may truly be right, given this many right of this many, with 95% confidence. */
export function atLeast(right: number, of: number): number {
  if (of === 0) return 0;
  const z = 1.645;
  const p = right / of;
  return (p + (z * z) / (2 * of) - z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of))) / (1 + (z * z) / of);
}

/** How often an answer has to be right before the learner may fill a line by itself. */
export const TARGET = 0.98;

/** Out of this many, lately, it is judged again. Fewer mistakes than this are not yet a pattern. */
export const LATELY = 200;
const PATTERN = 3;

/** Whether it is clearly wrong more often than it may be. */
export function isTooOftenWrong(right: number, of: number): boolean {
  // The highest share that may truly be right is one minus the lowest share that is wrong.
  return of - right >= PATTERN && 1 - atLeast(of - right, of) < TARGET;
}

/** About one in ten lines it is sure of goes to a person all the same. Otherwise nobody would see what it gets wrong. */
export const isSpotCheck = (rfqId: string, lineNo: number): boolean => crypto.createHash('sha256').update(`${rfqId}:${lineNo}`).digest()[0]! < 26;

export interface Part {
  /** Lines of this sort it was tested on, each with only what was known before it. */
  tested: number;
  /** From this sureness on it is right often enough. Null when that is not proven. */
  threshold: number | null;
  /** Of the tested lines, how many it would have answered alone, and how many of those rightly. */
  sure: number;
  right: number;
}
export interface Proof {
  tested: number;
  /** How often its first answer was the right one, sure or not. */
  right: number;
  repeats: Part;
  fresh: Part;
}

/** The latest lines, which are most like the ones to come. */
const MOST_TESTED = 3_000;

/** Tests the learner on the company's latest lines, each as if it had just come in. */
export async function prove(learner: Learner, examples: readonly Example[], pause: () => Promise<void> = async () => {}): Promise<Proof> {
  // The first fifth has too little before it to say anything about. Lines it filled in and a person approved are
  // tested like all others. Without them, those that were corrected would be left, and it would look worse than it is.
  const lines = examples.filter((_, i) => i >= examples.length / 5).slice(-MOST_TESTED);
  const answers: Array<{ sureness: number; right: boolean; repeat: boolean }> = [];
  for (const e of lines) {
    const guess = learner.guess(e.text, e.customerId, e);
    answers.push({ sureness: guess?.sureness ?? 0, right: guess?.itemId === e.itemId, repeat: guess?.repeat ?? false });
    await pause();
  }
  const part = (of: typeof answers): Part => {
    const best: Part = { tested: of.length, threshold: null, sure: 0, right: 0 };
    for (let step = 19; step >= 4; step--) {
      const threshold = step / 20;
      const sure = of.filter((a) => a.sureness >= threshold);
      const right = sure.filter((a) => a.right).length;
      if (atLeast(right, sure.length) >= TARGET) Object.assign(best, { threshold, sure: sure.length, right });
    }
    return best;
  };
  return {
    tested: lines.length,
    right: answers.filter((a) => a.right).length,
    repeats: part(answers.filter((a) => a.repeat)),
    fresh: part(answers.filter((a) => !a.repeat)),
  };
}

/** Whether it may answer this line alone. */
export function isSure(guess: Guess | null, proof: Proof | null): guess is Guess {
  const threshold = guess && proof && (guess.repeat ? proof.repeats : proof.fresh).threshold;
  return threshold !== null && threshold !== undefined && guess!.sureness >= threshold;
}
