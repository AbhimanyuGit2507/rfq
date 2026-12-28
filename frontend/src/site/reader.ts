import { decideFromSearch, evidenceFor, unreadWords, withoutQuantity, type DecisionCandidate } from '@cd/vertical-packs/rules';
import { openQuestion } from '../lib/open-question';
import type { RulePack, ShelfItem, Trade } from './trades/trade';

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
export type Shelf = Pick<Trade, 'pack' | 'shelf'>;

function quantities(pack: RulePack): [leading: RegExp, later: RegExp] {
  const units = [...Object.keys(pack.spec.uom_synonyms), 'pcs', 'pc', 'pieces', 'ea', 'each'].join('|');
  return [
    // "100 ea", or a whole number that is not part of a size: not 3/8 or 1/4-20, and not the 1 of 1 1/2.
    new RegExp(`^\\s*(?!\\d\\s+\\d+/)(\\d[\\d,]{0,8})(?:\\s*(?:${units})\\b\\.?|(?=\\s+(?!x\\b|-)))`, 'i'),
    // "lag bolts, 40 pcs"
    new RegExp(`(?<![\\w./-])(\\d[\\d,]{0,8})\\s*(?:${units})\\b`, 'i'),
  ];
}

function read(text: string, { pack, shelf }: Shelf): ReadLine {
  const [leading, later] = quantities(pack);
  const found = leading.exec(text) ?? later.exec(text);
  const qty = found ? Number(found[1]!.replaceAll(',', '')) : null;
  const line = { raw_text: text, qty };
  const wanted = withoutQuantity(line, pack);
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
export const readEmail = (email: string, trade: Shelf): ReadLine[] =>
  email
    .split('\n')
    .slice(0, 12)
    .map((l) => read(l.slice(0, 200), trade));

