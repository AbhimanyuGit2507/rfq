import { checkPick, decideFromSearch, evidenceFor, readGeneral, unreadWords, withoutQuantity, type DecisionCandidate } from '@cd/vertical-packs/rules';
import { openQuestion } from '../lib/open-question';
import type { Example, RulePack, ShelfItem } from './trades/trade';

export type Answer =
  | { state: 'settled'; item: ShelfItem; why: string }
  | { state: 'open'; title: string; detail: string | null; choices: ShelfItem[] }
  /** Words that are not a line of the list, such as a greeting. */
  | { state: 'words' };

export interface ReadLine {
  text: string;
  qty: number | null;
  answer: Answer;
}

/** What an email is read with: one trade's rules, and one supplier's items. */
export type Shelf = Pick<Example, 'pack' | 'shelf' | 'pairs'>;

function quantities(pack: RulePack): [leading: RegExp, later: RegExp] {
  const units = [...Object.keys(pack.spec.uom_synonyms), 'pcs', 'pc', 'pieces', 'ea', 'each'].join('|');
  return [
    // "100 ea", or a whole number that is not part of a size: not 3/8 or 1/4-20, and not the 1 of 1 1/2.
    new RegExp(`^\\s*(?!\\d\\s+\\d+/)(\\d[\\d,]{0,8})(?:\\s*(?:${units})\\b\\.?|(?=\\s+(?!x\\b|-)))`, 'i'),
    // "lag bolts, 40 pcs"
    new RegExp(`(?<![\\w./-])(\\d[\\d,]{0,8})\\s*(?:${units})\\b`, 'i'),
  ];
}

/** Goods without rules: every word and size has to be on the item, or be paired with a word on it. */
function readAny(text: string, wanted: string, { shelf, pairs = [] }: Shelf): Answer {
  const items = shelf.map((s) => ({ ...s, id: s.sku }));
  const checked = items.map((item) => ({ item, ...checkPick(wanted, items, { pick: item.id, proof: pairs, ask: [], alsoFits: [] }) }));
  const [only] = checked.filter((c) => c.problem === null);
  if (only) {
    const read = (as: string, said: typeof only.explained) => said.map((p) => `“${p.buyer}” ${as} “${p.item}”`).join(', ');
    if (only.unsure.length > 0) return { state: 'open', title: 'Is it this item?', detail: `Only if ${read('means', only.unsure)}`, choices: [only.item] };
    return { state: 'settled', item: only.item, why: read('read as', only.explained) };
  }
  const fits = checked.filter((c) => c.unexplained.length === 0);
  if (fits.length > 1) return { state: 'open', title: `${fits.length} items fit equally well`, detail: null, choices: fits.slice(0, 3).map((c) => c.item) };

  const shared = new Map(readGeneral(wanted, items).compared.map((c) => [c.item.id, c.shared.filter((w) => /[a-z]{2}/.test(w)).length]));
  const near = checked.filter((c) => shared.get(c.item.id)! + c.explained.length > 0).sort((a, b) => a.unexplained.length - b.unexplained.length || shared.get(b.item.id)! - shared.get(a.item.id)!);
  if (near.length === 0) return { state: 'words' };
  const alike = near.filter((c) => shared.get(c.item.id)! >= shared.get(near[0]!.item.id)!);
  return { state: 'open', title: 'Not in the item list', detail: near[0]!.problem!.replace('the item', 'The nearest item'), choices: alike.slice(0, 2).map((c) => c.item) };
}

function read(text: string, from: Shelf): ReadLine {
  const { pack, shelf } = from;
  const [leading, later] = quantities(pack);
  const found = leading.exec(text) ?? later.exec(text);
  const qty = found ? Number(found[1]!.replaceAll(',', '')) : null;
  const line = { raw_text: text, qty };
  const wanted = withoutQuantity(line, pack);
  if (pack.spec.any_product) {
    const answer = readAny(text, wanted, from);
    return { text, qty, answer: answer.state === 'words' && qty !== null ? { state: 'open', title: 'Not in the item list', detail: null, choices: [] } : answer };
  }
  const requested = pack.extract(wanted);
  const facts = Object.keys(requested).filter((k) => !k.startsWith('_'));
  if (facts.length === 0 && !(qty && found![0].trim() !== found![1])) return { text, qty, answer: { state: 'words' } };

  const unread = unreadWords(line, pack);
  const candidates = shelf.map((item): DecisionCandidate => {
    const evidence = evidenceFor(requested, item, pack, unread);
    const conflicts = evidence
      .filter((e) => e.state === 'conflict')
      .map((e) => ({ attribute: e.attribute, requested: e.requested ?? '', item: e.item ?? '' }));
    return { catalogItemId: item.sku, sku: item.sku, name: item.name, score: 1, stage: 'RETRIEVAL', evidence, conflicts };
  });
  // Search would bring back what resembles the line; the shelf is short enough to look at all of it.
  const matches = (c: DecisionCandidate) => c.evidence.filter((e) => e.state === 'match').length;
  const alike = candidates.filter((c) => c.evidence.some((e) => e.state === 'match' && e.reliability === 'high')).sort((a, b) => a.conflicts.length - b.conflicts.length || matches(b) - matches(a));
  const decision = decideFromSearch(alike);
  const onShelf = (sku: string) => shelf.find((i) => i.sku === sku)!;
  if (decision.chosen) return { text, qty, answer: { state: 'settled', item: onShelf(decision.chosen.catalogItemId), why: decision.reason } };

  const question = openQuestion({ match_decision: decision.decision, match_reason: decision.reason, alternatives: decision.alternatives });
  return { text, qty, answer: { state: 'open', ...question, choices: decision.alternatives.slice(0, decision.decision === 'no_match' ? 2 : 3).map((a) => onShelf(a.catalogItemId)) } };
}

/** Each line of the email with what the product's own rules make of it. */
export const readEmail = (email: string, from: Shelf): ReadLine[] =>
  email
    .split('\n')
    .slice(0, 12)
    .map((l) => read(l.slice(0, 200), from));

