# ADR-024: An unsure line is left blank

**Status:** accepted. Replaces the confidence bands of §14.5 as the way an item gets onto a line.

## Context

Matching used to put the best-ranked item on every line and attach a confidence number. A wrong size or grade
looked the same as a right one, just with a lower number, and one edit was enough to lose the warning.

## Decision

Each candidate is compared with what the buyer wrote, attribute by attribute (`compareAttributes` in
`packages/vertical-packs`). Each attribute is one of: match, conflict, missing on the item, item less specific,
buyer less specific, buyer ambiguous, or not stated. `backend/src/modules/matching/decision.ts` turns that into:

- `matched`: exactly one item agrees with everything stated, at least two high-reliability attributes agree, and the
  item has no important attribute the buyer left out.
- `needs_choice`: something fits, but the line does not settle which. The line has no item; the candidates and the
  open question are shown.
- `no_match`: every candidate contradicts the line. The closest are shown with what differs.

A finish the buyer left out does not hold up a match, unless the same thing also comes in something else they left out:
a "3/8 x 5 pipe nipple" is black, brass or stainless. An item with a word we do not know that may be short for one the
buyer wrote ("nppl") counts as another that may fit.

Words that no attribute covers ("45 degree elbow") count as one more fact when the item has every one of them and its
name gives no number the buyer left out. A number alone is no such word: "lock washer, 6" stands under many headings. Four such words with a number among them are enough by themselves.

An item whose name says that it is no longer to be used ("DO NOT USE", "OBSOLETE", "REPLACED BY") is never chosen, not
even by its number, and does not hold up the item that replaced it. It is shown when nothing else fits.

A part number counts wherever it stands in the line, also when the model did not mark it as one, as long as the catalog
or the customer's list has it. It, or wording confirmed before, matches directly unless it contradicts the description. Then it goes to
a person with both facts shown.

The language model orders suggestions and may raise a doubt. It can never select an item.

`UNMATCHED_LINE` already blocks submission, so a blank line cannot be sent.

## Consequences

- Reps answer some questions a veteran would not ask ("1/2 x 2 grade 5" without a thread). Their answer is remembered
  for that customer, so the same question is asked once.
- The evidence is stored on the line (migration 0016) and re-read on every edit, so a conflict cannot be edited away.
- The measure that matters is wrong items placed, not lines filled. `backend/test/accuracy.integration.test.ts`
  fails on a single wrong item.
