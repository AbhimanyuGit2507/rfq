# ADR-050: Search by meaning, and parts knowledge

Status: accepted, December 2026.

## The problem

Buyers write "garbage bags", the item list says "TRASH LINER". Search by words and letters does not find that, and the proof that ADR-047 asks for cannot be given in code. A large model knows it, but it is asked only about what search has found, and it may be wrong.

## Search by meaning

- A small open model on our own server (EmbeddingGemma 2, reduced to 8 bits, 768 numbers for each text) writes down what each item means, and then each line. No text leaves our servers for it. It was chosen out of several on the real lines of ADR-049 and on 400 more from eight other industries.
- The meanings stand in their own table, `catalog_item_meanings`, and are filled in the background after an import, a connection to an ERP or a change of name. Until 95 in 100 items are read, search works without them, because the ones that were read would be preferred to the others.
- The 40 nearest items join what the other kinds of search found. The model that puts suggestions in order (ADR-034) and the place in meaning together decide the order.
- Postgres compares a line with all items of the company, without an index that would only come near. With 100,000 items that took about 0.1 seconds for a line on a busy machine with four processors.
- The assistant finds passages of the company's own documents in the same way.
- If the service is away, search does without it.
- Reading a new item list takes long, and people wait for quotes meanwhile. So lines go first on the processor, items are read when nobody waits, and lines are not read at all until the items are.
- With the terms and the meaning, 60 requests with 360 lines that came in at once were drafted in 23 seconds instead of 17, while the items were still being read.

A likeness in meaning is never proof. It changes what is found and shown, and never what is filled in.

## Parts knowledge

Which words are the same is written down, and not left to a model alone:

- **The shared list**: 2,181 entries with 7,084 wordings in `packages/vertical-packs/terms`. It was written from trade knowledge and checked by a second strict reader. Both were AI, and no tradesperson has confirmed it yet. Neither saw the lines of the test. An entry holds only what always means the same: kinds of a thing, brands that stand for one maker and words that merely go together are left out. A company can switch off any entry for itself. By itself, the list only suggests an item and says what to check: "Fits if 'garbage bag' means 'can liner'". When the large model names the same item, the two together are proof.
- **The company's own terms**: added on the page "Parts knowledge", or from a file. They come before the shared ones, and are proof by themselves.
- **Suggestions**: when the model names an item and only one pair of words is unproven, and a person then approves that item, the pair is remembered. Once two different quotes agree, an admin is asked whether it always holds. Nothing counts before somebody has said yes. Nothing is recorded where learning is switched off for the company or the customer. What one company says is never shown to or used for another.

A wording with two meanings, such as `NC` (coarse thread, normally closed), helps to find items and proves nothing.

An independent review found lines where two names were read into words that merely stand near each other. So:

- What stands between two words stays there. "Trash can with liner" is no trash can liner, "knife and blades" no knife blade. "Hook and loop" is an entry with its "and".
- A word of the item answers for one word of the line, not for two: "tape gun with tape" is more than a tape gun.
- A wording is refused when reading it loses the word that tells it apart. "A/T tire" would be read as "tire", and every tire would be one.
- "FITTING, GREASE" is read as "grease fitting" because of its comma. Without it, "VALVE BALL" may be a ball.
- 1/2 male by 3/4 female and 3/4 male by 1/2 female are two different fittings, although the words and the sizes are the same.

What was learned from quotes is deleted together with what else was learned from them. A term that an admin agreed to stays, without the quotes it came from.

What the model is asked now has the terms of each line, and how buyers wrote an item in quotes that were approved, without saying who.

## Asking, although one item has every word

On the open lines, "exactly one item has every word of the line" would have named the right item 102 times and a wrong one never, and the lines are still left to a person. With the right item taken out of the catalog, the rule named another one for 3 of 533 lines, such as blades for a knife. A company does get asked for what it does not stock. So that item is the first suggestion, with the reason, and a person accepts it with one click.

## Result, without a large AI model

Held-back lines, before and after. Nobody looked at these lines while the rules were written.

| | Lines | Filled in right | Filled in wrong | Right item among the suggestions | Of the lines left to a person, right item first |
|---|---|---|---|---|---|
| Eight more industries, any products | 200 | 6, then 6 | 0, then 0 | 96.9%, then 97.9% | 83.8%, then 88.8% |
| Fasteners | 150 | 54, then 54 | 0, then 0 | 90.5%, then 94.7% | 71.4%, then 96.8% |
| Plumbing | 150 | 30, then 30 | 0, then 0 | 92.3%, then 95.7% | 86.7%, then 87.8% |
| Electrical | 150 | 26, then 26 | 0, then 0 | 93.5%, then 95.1% | 86.9%, then 90.9% |

So suggestions get better, and the number of lines filled in does not. For any products, filling in needs the large model. The item lists of the test are made up, with similar items next to each right one, and are much shorter than many real ones. No tradesperson has checked the answers yet.
