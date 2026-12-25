import { compilePack, decideFromSearch, evidenceFor, unreadWords, withoutQuantity, type DecisionCandidate } from '@cd/vertical-packs/rules';
import fasteners from '@cd/vertical-packs/fasteners/pack.yaml';
import { openQuestion } from '../lib/open-question';
import { SHELF, type ShelfItem } from './catalog';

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

const pack = compilePack(fasteners);
const UNITS = [...Object.keys(pack.spec.uom_synonyms), 'pcs', 'pc', 'pieces', 'ea', 'each'].join('|');
/** "100 ea", or a whole number that is not part of a size: not 3/8 or 1/4-20, and not the 1 of 1 1/2. */
const QUANTITY = new RegExp(`^\\s*(?!\\d\\s+\\d+/)(\\d[\\d,]{0,8})(?:\\s*(?:${UNITS})\\b\\.?|(?=\\s+(?!x\\b|-)))`, 'i');
/** "lag bolts, 40 pcs" */
const QUANTITY_LATER = new RegExp(`(?<![\\w./-])(\\d[\\d,]{0,8})\\s*(?:${UNITS})\\b`, 'i');

function read(text: string): ReadLine {
  const found = QUANTITY.exec(text) ?? QUANTITY_LATER.exec(text);
  const qty = found ? Number(found[1]!.replaceAll(',', '')) : null;
  const line = { raw_text: text, qty };
  const wanted = withoutQuantity(line, pack);
  const requested = pack.extract(wanted);
  const facts = Object.keys(requested).filter((k) => !k.startsWith('_'));
  if (facts.length === 0 && !(qty && found![0].trim() !== found![1])) return { text, qty, answer: { state: 'words' } };

  const unread = unreadWords(line, pack);
  const candidates = SHELF.map((item): DecisionCandidate => {
    const evidence = evidenceFor(requested, item, pack, unread);
    const conflicts = evidence
      .filter((e) => e.state === 'conflict')
      .map((e) => ({ attribute: e.attribute, requested: e.requested ?? '', item: e.item ?? '' }));
    return { catalogItemId: item.sku, sku: item.sku, name: item.name, score: 1, stage: 'RETRIEVAL', evidence, conflicts };
  });
  // Search would bring back what resembles the line; the shelf is short enough to look at all of it.
  const alike = candidates.filter((c) => c.evidence.some((e) => e.state === 'match' && e.reliability === 'high'));
  const decision = decideFromSearch(alike);
  const onShelf = (sku: string) => SHELF.find((i) => i.sku === sku)!;
  if (decision.chosen) return { text, qty, answer: { state: 'settled', item: onShelf(decision.chosen.catalogItemId), why: decision.reason } };

  const question = openQuestion({ match_decision: decision.decision, match_reason: decision.reason, alternatives: decision.alternatives });
  return { text, qty, answer: { state: 'open', ...question, choices: decision.alternatives.slice(0, decision.decision === 'no_match' ? 2 : 3).map((a) => onShelf(a.catalogItemId)) } };
}

/** Each line of the email with what the product's own rules make of it. */
export const readEmail = (email: string): ReadLine[] =>
  email
    .split('\n')
    .slice(0, 12)
    .map((l) => read(l.slice(0, 200)));

