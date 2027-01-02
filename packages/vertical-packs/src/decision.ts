import type { Evidence, MatchCandidate, MatchDecision } from '@cd/contracts';
import { sayValue } from './compare.js';
import { checkPick, generalWords, sayWords, type GeneralItem, type ModelPick } from './general.js';
import { notOnItem, type Terms } from './terms.js';

/** Two agreeing high-reliability facts (e.g. product and diameter) are the least that can identify an item. */
const MIN_HIGH_MATCHES = 2;

export interface DecisionCandidate extends MatchCandidate {
  evidence: Evidence[];
  /** The item list says not to use it. It is never chosen, only shown. */
  retired?: boolean;
  /** Near in meaning whatever it is called, or only among the few that are nearest. Something always is. */
  meant?: 'alike' | 'nearest';
}

export interface Decision {
  decision: MatchDecision;
  chosen: DecisionCandidate | null;
  alternatives: DecisionCandidate[];
  confidence: number;
  reason: string;
  /** The item the model named, and wordings nobody has yet said mean the same. Nothing else is open. */
  unsure?: { itemId: string; pairs: Array<{ buyer: string; item: string }> };
}

/** Four words of the line on the item, one of them a number, say as much as a product and its size. */
function highMatches(evidence: readonly Evidence[]): number {
  return evidence
    .filter((e) => e.state === 'match' && e.reliability === 'high')
    .reduce((sum, e) => sum + (e.attribute === 'wording' && /^\d/m.test(e.item!.replaceAll(', ', '\n')) && e.item!.split(', ').length >= 4 ? 2 : 1), 0);
}

const label = (key: string) => key.replaceAll('_', ' ');
const list = (parts: string[]) =>
  parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

const sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1);

export function hasConflict(evidence: readonly Evidence[] | null | undefined): boolean {
  return Boolean(evidence?.some((e) => e.state === 'conflict'));
}

export function describeEvidence(e: Evidence): string {
  const a = label(e.attribute);
  switch (e.state) {
    case 'match':
      if (e.attribute === 'wording') return `${sayValue(e.item)} is on both`;
      return `${a} ${sayValue(e.item)} agrees`;
    case 'conflict':
      return `buyer asked for ${a} ${sayValue(e.requested)}, item is ${sayValue(e.item)}`;
    case 'missing_on_item':
      return `buyer asked for ${a} ${sayValue(e.requested)}, the item does not say`;
    case 'item_less_specific':
      return `buyer asked for ${a} ${sayValue(e.requested)}, the item only says ${sayValue(e.item)}`;
    case 'buyer_less_specific':
      return `buyer only said ${sayValue(e.requested)}, item is ${sayValue(e.item)}`;
    case 'buyer_ambiguous':
      return `buyer gave more than one ${a}`;
    case 'not_stated':
      if (e.attribute === 'product') return `buyer did not say what kind of item it is, this one is “${sayValue(e.item)}”`;
      return `buyer did not give the ${a}, item is ${sayValue(e.item)}`;
    case 'buyer_adds':
      return `buyer wrote “${sayWords(e.requested)}”, the item does not mention it`;
    case 'item_adds':
      return `item says “${sayWords(e.item)}”, the buyer did not`;
  }
}

/** How far off the sizes are, so 2 comes before 3/4 when the buyer asked for 2-1/4. */
function distance(c: DecisionCandidate): number {
  return c.evidence
    .filter((e) => e.state === 'conflict')
    .reduce((sum, e) => {
      const gap = Math.abs(Number(e.requested) - Number(e.item));
      return sum + (Number.isFinite(gap) ? gap / Math.max(Number(e.requested), 0.01) : 1);
    }, 0);
}

/** Open questions about a candidate. A finish the buyer did not mention is shown but does not hold up a match. */
export function openQuestions(evidence: readonly Evidence[]): Evidence[] {
  return evidence.filter(
    (e) => e.state !== 'match' && e.state !== 'conflict' && !(e.state === 'not_stated' && e.reliability === 'low'),
  );
}

/**
 * One shared word, "mil" on a glove and on a trash bag, is enough to be found but no reason to be suggested:
 * an item has to have more than half as many of the buyer's words as the nearest one, or be nearest in meaning.
 */
function nearOnes(items: DecisionCandidate[], words: number): DecisionCandidate[] {
  const has = (c: DecisionCandidate) => words - c.evidence.filter((e) => e.state === 'buyer_adds').flatMap((e) => e.requested?.split(', ') ?? []).length;
  const most = Math.max(...items.map(has));
  if (most > 0) return items.filter((c) => c.meant === 'alike' || (c.meant && has(c) > 0) || has(c) * 2 > most);
  // Search always finds something. Without one word or size in common it is a flat washer for a trash liner.
  return words > 0 ? items.filter((c) => c.meant === 'alike' || c.evidence.some((e) => e.state === 'match')) : items;
}

/** `nppl` for nipple, `hvy` for heavy: the same first letter, and the others in the same order. */
function isShortFor(short: string, word: string): boolean {
  if (short.length >= word.length || short[0] !== word[0]) return false;
  let at = 0;
  for (const letter of word) if (letter === short[at]) at += 1;
  return at === short.length;
}

/** Nothing is open but words we do not know, and what the buyer wrote may be one of those in full. */
function mayMeanTheSame(open: readonly Evidence[]): boolean {
  if (!open.every((e) => e.state === 'buyer_adds' || (e.state === 'item_adds' && e.reliability === 'low'))) return false;
  const unknown = open.flatMap((e) => (e.state === 'item_adds' ? (e.item?.split(', ') ?? []) : []));
  const asked = open.flatMap((e) => (e.state === 'buyer_adds' ? (e.requested?.split(', ') ?? []) : []));
  return asked.every((w) => unknown.some((u) => isShortFor(u, w)));
}

const NOTHING_LIKE_IT = 'None of your items resembles this line';

const askAboutRetired = (candidate: DecisionCandidate, how: string): Decision => ({
  decision: 'needs_choice',
  chosen: null,
  alternatives: [candidate],
  confidence: 0.3,
  reason: `${how}, but the item list says it is no longer to be used: ${candidate.name ?? candidate.sku}`,
});

/** The buyer named an item, or this customer's wording was confirmed before. Any contradiction still goes to a person. */
export function decideKnown(candidate: DecisionCandidate, confidence: number, how: string): Decision {
  const conflicts = candidate.evidence.filter((e) => e.state === 'conflict');
  if (candidate.retired) return askAboutRetired(candidate, how);
  if (conflicts.length === 0) {
    return { decision: 'matched', chosen: candidate, alternatives: [], confidence, reason: how };
  }
  return {
    decision: 'needs_choice',
    chosen: null,
    alternatives: [candidate],
    confidence: 0.3,
    reason: `${how}, but ${list(conflicts.map(describeEvidence))}`,
  };
}

/** What only the shared list takes for the same makes an item fit, and does not prove it. */
const byList = (c: DecisionCandidate) => c.evidence.find((e) => e.attribute === 'wording' && e.state === 'match' && e.reliability === 'low');

/**
 * Items found by search. `all` is best first; order only affects what is offered, never what is chosen.
 * `words` is how many words of the line there are to go by, where it is read word by word.
 */
export function decideFromSearch(
  all: DecisionCandidate[],
  rejectedByReview: ReadonlySet<string> = new Set(),
  sameWording: string | null = null,
  words = 0,
): Decision {
  const ordered = all.filter((c) => !c.retired);
  const fits = ordered.filter((c) => !hasConflict(c.evidence));
  const named = fits.find((c) => c.catalogItemId === sameWording);
  const others = fits.filter((c) => c !== named);
  const viable = named ? [named, ...others] : fits;

  if (viable.length === 0) {
    const old = all.find((c) => c.retired && !hasConflict(c.evidence));
    if (old) return askAboutRetired(old, `Only ${old.sku ?? 'an old item'} fits`);
    const byDistance = [...ordered].sort((a, b) => a.conflicts.length - b.conflicts.length || distance(a) - distance(b));
    // A washer is no help to someone who asked for a screw, unless there is nothing nearer.
    const otherKind = (c: DecisionCandidate) => c.evidence.some((e) => e.attribute === 'product' && e.state === 'conflict');
    const closest = byDistance.filter((c) => !otherKind(c) || otherKind(byDistance[0]!)).slice(0, 3);
    return {
      decision: 'no_match',
      chosen: null,
      alternatives: closest,
      confidence: 0,
      reason: closest[0]
        ? `None of your items fits. Closest: ${list(closest[0].evidence.filter((e) => e.state === 'conflict').map(describeEvidence))}`
        : NOTHING_LIKE_IT,
    };
  }

  // Word for word the item's own name says which one it is, unless another item is that and more.
  const isThatAndMore = (c: DecisionCandidate) => {
    const open = openQuestions(c.evidence);
    return open.length > 0 && open.every((e) => e.state === 'item_adds' || e.state === 'not_stated');
  };
  if (named && !rejectedByReview.has(named.catalogItemId) && !others.some(isThatAndMore)) {
    return {
      decision: 'matched',
      chosen: named,
      alternatives: others.slice(0, 3),
      confidence: 0.95,
      reason: 'The buyer wrote exactly what the item is called',
    };
  }

  const identified = viable.filter((c) => highMatches(c.evidence) >= MIN_HIGH_MATCHES);
  const proven = identified.filter((c) => openQuestions(c.evidence).length === 0 && !byList(c));
  // Fits just as well, apart from a word in its name that we do not know. It may be the one the buyer means.
  const mayFit = identified.filter((c) => !proven.includes(c) && ((byList(c) && openQuestions(c.evidence).length === 0) || mayMeanTheSame(openQuestions(c.evidence))));
  const best = proven.length === 1 && mayFit.length === 0 ? proven[0]! : null;
  // A finish the buyer left out is no matter if this is the only one there is. It is if the same thing
  // also comes in, say, brass: then the buyer left out which.
  const leftOut = best?.evidence.find((e) => e.state === 'not_stated');
  const comesOtherwise = leftOut && identified.some((c) => c !== best && openQuestions(c.evidence).every((e) => e.state === 'not_stated'));
  const only = comesOtherwise ? null : best;
  if (only && !rejectedByReview.has(only.catalogItemId)) {
    return {
      decision: 'matched',
      chosen: only,
      alternatives: viable.filter((c) => c !== only).slice(0, 3),
      confidence: 0.95,
      reason: `Only item that fits: ${list(only.evidence.filter((e) => e.state === 'match').map((e) => label(e.attribute)))} all agree`,
    };
  }

  const fitting = proven.length > 0 ? [...proven, ...mayFit] : [];
  const offered = nearOnes([...fitting, ...viable.filter((c) => !fitting.includes(c))], words).slice(0, 5);
  if (offered.length === 0) return { decision: 'no_match', chosen: null, alternatives: [], confidence: 0, reason: NOTHING_LIKE_IT };
  let reason: string;
  if (only) reason = 'The review step raised a doubt about the best fit';
  else if (best && leftOut) reason = describeEvidence(leftOut);
  else if (fitting.length > 1) reason = `${fitting.length} items fit everything the buyer wrote`;
  else {
    const open = openQuestions(offered[0]!.evidence);
    const listed = byList(offered[0]!);
    reason = open.length > 0 ? open.slice(0, 2).map(describeEvidence).map(sentence).join('. ') : listed ? `Fits if “${listed.requested}” means “${listed.item}”` : 'The line does not say enough to identify one item';
  }
  return { decision: 'needs_choice', chosen: null, alternatives: offered, confidence: 0.5, reason: sentence(reason) };
}

/**
 * One item alone has every word of the line, but says more than the buyer did. It is offered first and not filled
 * in: when a company does not stock what was asked for, the one item left with those words is often another thing.
 */
export function offerFullest(found: Decision, line: string, all: readonly DecisionCandidate[], items: readonly GeneralItem[], terms: Terms): Decision {
  if (found.decision === 'matched' || new Set(generalWords(line)).size < 2) return found;
  const full = items.filter((i) => notOnItem(line, [i.name, i.description], terms).length === 0);
  const candidate = full.length === 1 && all.find((c) => c.catalogItemId === full[0]!.id);
  if (!candidate || candidate.retired || candidate.evidence.some((e) => e.state === 'conflict' || e.state === 'buyer_adds')) return found;
  const open = openQuestions(candidate.evidence).slice(0, 2).map(describeEvidence);
  const listed = byList(candidate);
  const others = found.alternatives.filter((a) => a.catalogItemId !== candidate.catalogItemId);
  return {
    ...found,
    alternatives: [candidate, ...others].slice(0, 5),
    reason: `Only ${candidate.sku ?? 'the first item'} has every word of the line${listed ? `, if “${listed.requested}” means “${listed.item}”` : ''}${open.length ? `, but ${list(open)}` : ''}`,
  };
}

/**
 * The model said which item is meant. It is taken only if the buyer's words prove it (`checkPick`), and is
 * otherwise the first suggestion, with what is open. What was read as different is never overruled.
 */
export function decidePicked(found: Decision, line: string, all: readonly DecisionCandidate[], items: readonly GeneralItem[], said: Omit<ModelPick, 'pick'> & { pick: string | null }, terms?: Terms): Decision {
  const picked = all.find((c) => c.catalogItemId === said.pick);
  if (found.decision === 'matched' || !picked || picked.retired || hasConflict(picked.evidence)) return found;
  const usable = new Set(all.filter((c) => !c.retired).map((c) => c.catalogItemId));
  const { problem, explained, unsure } = checkPick(line, items.filter((i) => usable.has(i.id)), { ...said, pick: picked.catalogItemId }, terms);
  const others = found.alternatives.filter((a) => a.catalogItemId !== picked.catalogItemId);
  if (problem || unsure.length > 0) {
    const open = problem ? `but ${problem}` : `if ${list(unsure.slice(0, 3).map((p) => `“${p.buyer}” means “${p.item}”`))}`;
    return {
      decision: 'needs_choice',
      chosen: null,
      alternatives: [picked, ...others].slice(0, 5),
      confidence: 0.5,
      reason: `Probably ${picked.sku ?? 'the first item'}, ${open}`,
      ...(problem ? {} : { unsure: { itemId: picked.catalogItemId, pairs: unsure } }),
    };
  }
  const meant = explained.map((p): Evidence => ({ attribute: 'wording', state: 'match', requested: p.buyer, item: p.item, reliability: 'medium' }));
  return {
    decision: 'matched',
    chosen: { ...picked, evidence: [...picked.evidence.filter((e) => e.state !== 'buyer_adds'), ...meant] },
    alternatives: others.slice(0, 3),
    confidence: 0.9,
    reason: `Everything the buyer wrote is on this item${explained.length ? `, with ${list(explained.slice(0, 3).map((p) => `“${p.buyer}” read as “${p.item}”`))}` : ''}`,
  };
}

/**
 * This customer confirmed the item for nearly the same words before. It is offered first, and never chosen:
 * the words are not the same, so a person has to say that they mean the same.
 */
export function offerRemembered(decision: Decision, remembered: { candidate: DecisionCandidate; wording: string }): Decision {
  const { candidate, wording } = remembered;
  if (decision.decision === 'matched' || candidate.retired || hasConflict(candidate.evidence)) return decision;
  return {
    decision: 'needs_choice',
    chosen: null,
    alternatives: [candidate, ...decision.alternatives.filter((a) => a.catalogItemId !== candidate.catalogItemId)].slice(0, 5),
    confidence: 0.5,
    reason: `This customer got ${candidate.sku ?? 'this item'} for nearly the same words before: “${wording}”`,
  };
}
