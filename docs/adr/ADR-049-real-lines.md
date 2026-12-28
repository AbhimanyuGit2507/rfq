# ADR-049: Measured on lines that real buyers wrote

Status: accepted, December 2026.

## The test set

- 900 lines from public purchase records, 300 each for fasteners, plumbing and electrical, drawn at random before Counterdesk read them. Two readers worked out the right answer separately, from the line and never from the rules. They agreed on 845. Both readers were AI, and no tradesperson has confirmed the answers yet.
- The lines belong to others, so they are not in this repository. Fastener lines: State of Delaware (public domain). Plumbing and electrical lines: City of Los Angeles (CC BY 4.0). The catalogs are made up, with near misses beside each right item.
- `backend/test/real-lines.integration.test.ts` runs them through the whole platform. `REAL_LINES_DIR` says where they are, and without it the test is skipped. Half of the lines are held back: the test shows only their totals, so that nobody tunes the rules to them. They are never used for training.

## Shorthand

- Buyers write `HCS 3/8-16X2 YZ8`. A pack can list what its trade writes short and what it says in full (`shorthand`), and that is read before anything else.
- A short form is only listed if it can mean nothing else beside the words around it. How something is packed or priced (`KEG`, `25PK`, `/FT`) stays unread, so a person looks at it.
- "Stainless" alone is still a question, also when only one kind is on the shelf.
- What a line says twice is read twice. When the second says something else, the line goes to a person.

## Result, without an AI model

Of the 150 lines held back for each trade:

| | Filled in, before | Filled in, after | Wrong, before | Wrong, after | Right item among the suggestions |
|---|---|---|---|---|---|
| Fasteners | 2 | 54 | 0 | 0 | 91 in 100 |
| Plumbing | 7 | 30 | 2 | 0 | 92 in 100 |
| Electrical | 23 | 26 | 0 | 0 | 94 in 100 |

The rest goes to a person. Of these, 33, 22 and 25 lines were unclear, so asking was right. Much of what is still open has makers' words and uncommon goods, which more rules would not cover.

Without the rules of a trade ("Any products") and without a model, 0, 2 and 14 of the 150 were filled in, none wrong.

## With an AI model

A small check with a free model (gpt-oss-120b, setting "Any products"), on 84 of the held-back lines (30 fasteners, 30 plumbing, and 24 electrical before the free allowance of the day was used up): of the 49 items it named for lines that search had left open, 43 were right and 6 wrong. The proof that code asks for (ADR-047) let none of the wrong ones through, and only few of the right ones. So a model is good for the first suggestion and not for filling in alone, and a trained model has to be better than 43 of 49 to change that.
