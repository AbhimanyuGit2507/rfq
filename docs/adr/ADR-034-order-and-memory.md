# ADR-034: A small model orders suggestions, and a customer's memory can be seen, switched off and wiped

**Status:** accepted

## Context

When the product is not sure, a rep picks from a list of suggestions. The right item was usually on the list and often not
first. What a customer's approved quotes taught us was used only for exactly the same words, and nobody could see or
delete it for one customer.

## Decision

**Order**

- **`cross-encoder/ettin-reranker-17m-v1` (Apache 2.0) scores each suggestion against the line.** It runs in the sidecar,
  on the processor, and sends nothing out. The file is 67 MB, and its version and checksum are fixed in the image.
- **It only orders.** What is filled in is decided by the same checks as before and does not depend on the order. Its score
  is not a sign of certainty and is not shown.
- Without it the order of the language model's review counts, and without that the order of the search. After
  one call that fails or takes longer than 15 seconds, the rest of the request goes on without it.
- The smaller, rounded versions of the file lost accuracy and are not used.

**Memory of a customer**

- **Exactly the same words fill the line in, as before. Nearly the same words only suggest the item,** first and with the
  reason. Nearly means the same numbers in the same order and the same words apart from order, plurals, abbreviations and
  one-letter slips. When such wordings point to two items, nothing is suggested from them.
- **Off** means that nothing is learned from the customer's quotes and nothing learned from them is used. It is kept, so
  switching on again picks up where it was.
- **Forget** deletes the wordings and part numbers learned from the customer. A part number list that somebody imported
  was not learned and stays, as do requests, quotes and prices, which hold the buyer's own words.
- **Wording used for everyone needs two customers who confirmed it and whose memory is on.** Off and Forget check this
  again and remove it otherwise. What an admin entered by hand stays.
- The log says who did it and how much was removed, not what.

## Measured

Real purchase lines of two cities, worded differently from the catalog. Right item first, in the whole product, with the
stand-in for the language model:

| | Lines | Before | With the model |
|---|---|---|---|
| Washington, DC | 291 | 79.7% | 85.6% (21 better, 4 worse) |
| Austin | 347 | 74.9% | 76.4% (19 better, 14 worse) |

- The items filled in are the same in both cases. The difference in Austin is too small to be sure of.
- Against the order of a real language model there are only 40 lines from Austin: 33 right first with that model, 34 with
  this one. That does not show which is better.
- Nearly the same words: 113 found among 4,169 new wordings in Austin orders, 110 of them the same item.
- About 0.1 seconds a line on two processor cores. Lines that are settled without a person are left out.

## Consequences

- Building the sidecar image needs `huggingface.co`.
- Part numbers saved before this count as learned, because there is no telling where they came from.
- A backup restored later brings back what was forgotten. The runbook says how to forget it again.
