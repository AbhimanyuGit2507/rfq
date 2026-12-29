/** What the right answer is for one buyer line. */
export interface ExpectedLine {
  /** The line as the buyer wrote it, used to recognise it in failures. */
  text: string;
  /** SKU when the line identifies one item. `choose` when a careful rep would have to ask. `none` when we do not sell it. */
  expect: string;
  /** The quantity asked for, where the case checks it. */
  qty?: number;
  /** For `choose`: SKUs that must be among the suggestions. */
  offers?: string[];
  /** For `choose`: the usual item, where the trade would send it without a question. Taking it is right too. */
  accepts?: string;
}

export interface EvalCase {
  id: string;
  /** Lines in the email body, or in an attached CSV. */
  via: 'body' | 'csv';
  content: string;
  lines: ExpectedLine[];
}

export interface ActualLine {
  chosenSku: string | null;
  qty?: number | null;
  suggestedSkus: string[];
  reason: string | null;
}

export type Outcome =
  | 'right_match'
  | 'right_abstain'
  /** An item was put on the quote and it is not the right one. The only outcome that can ship a wrong part. */
  | 'wrong_match'
  /** Left for the rep although the line was clear. Costs time, not trust. */
  | 'missed_match'
  /** The line never became a quote line. */
  | 'lost_line'
  /** A quote line the buyer never asked for, such as an address read as an item. */
  | 'extra_line';

export interface EvalReport {
  lines: number;
  outcomes: Record<Outcome, number>;
  /** Of the lines filled in automatically, how many were right. */
  matchPrecision: number;
  /** Of the lines that could be filled in, how many were. */
  matchCoverage: number;
  /** Of the lines left to the rep where a right answer exists, how often it was among the suggestions. */
  suggestionRecall: number;
  /** Of the lines that name one item and were left to the rep, how often that item was the first suggestion. */
  firstSuggestion: number;
  /** Lines whose quantity is not the one asked for. */
  wrongQty: number;
  failures: Array<{ caseId: string; outcome: Outcome | 'not_suggested' | 'wrong_qty'; text: string; expect: string; got: string | null; reason: string | null }>;
}

const ratio = (a: number, b: number) => (b === 0 ? 1 : Number((a / b).toFixed(4)));

export function scoreLine(expected: ExpectedLine, actual: ActualLine | undefined): Outcome {
  if (!actual) return 'lost_line';
  const shouldMatch = expected.expect !== 'choose' && expected.expect !== 'none';
  if (actual.chosenSku !== null && actual.chosenSku === expected.accepts) return 'right_match';
  if (actual.chosenSku !== null) return shouldMatch && actual.chosenSku === expected.expect ? 'right_match' : 'wrong_match';
  return shouldMatch ? 'missed_match' : 'right_abstain';
}

export function scoreCases(results: Array<{ case: EvalCase; actual: ActualLine[] }>): EvalReport {
  const outcomes: Record<Outcome, number> = { right_match: 0, right_abstain: 0, wrong_match: 0, missed_match: 0, lost_line: 0, extra_line: 0 };
  const failures: EvalReport['failures'] = [];
  let lines = 0;
  let answerable = 0;
  let suggested = 0;
  let first = 0;
  let wrongQty = 0;
  let clear = 0;
  let clearRight = 0;

  for (const { case: c, actual } of results) {
    c.lines.forEach((expected, i) => {
      lines++;
      const got = actual[i];
      const outcome = scoreLine(expected, got);
      outcomes[outcome]++;
      if (expected.expect !== 'choose' && expected.expect !== 'none') {
        clear++;
        if (outcome === 'right_match') clearRight++;
      }
      const failure = { caseId: c.id, text: expected.text, expect: expected.expect, got: got?.chosenSku ?? null, reason: got?.reason ?? null };
      if (outcome !== 'right_match' && outcome !== 'right_abstain') failures.push({ ...failure, outcome });
      if (got && expected.qty !== undefined && got.qty !== expected.qty) {
        wrongQty++;
        failures.push({ ...failure, outcome: 'wrong_qty', reason: `Quantity ${got.qty ?? 'missing'}, asked for ${expected.qty}` });
      }

      const wanted = outcome === 'missed_match' ? [expected.expect] : outcome === 'right_abstain' ? (expected.offers ?? []) : [];
      if (wanted.length > 0) {
        answerable++;
        if (outcome === 'missed_match' && got!.suggestedSkus[0] === expected.expect) first++;
        if (wanted.every((sku) => got!.suggestedSkus.includes(sku))) suggested++;
        else failures.push({ ...failure, outcome: 'not_suggested' });
      }
    });
    for (const extra of actual.slice(c.lines.length)) {
      outcomes.extra_line++;
      failures.push({ caseId: c.id, outcome: 'extra_line', text: '(not asked for)', expect: 'no line', got: extra.chosenSku, reason: extra.reason });
    }
  }

  return {
    lines,
    outcomes,
    matchPrecision: ratio(outcomes.right_match, outcomes.right_match + outcomes.wrong_match),
    matchCoverage: ratio(clearRight, clear),
    suggestionRecall: ratio(suggested, answerable),
    firstSuggestion: ratio(first, outcomes.missed_match),
    wrongQty,
    failures,
  };
}
