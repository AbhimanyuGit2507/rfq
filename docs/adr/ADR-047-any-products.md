# ADR-047: Any products, with the AI's choice checked by code

Status: accepted, December 2026

## Why

Until now the item was chosen by rules written for fasteners, pipe and electrical supplies. Everything else was matched by part number and equal wording, so most of it was left to a person. Rules for every kind of goods cannot be written, and a model alone sometimes names a wrong item.

## How a line is matched

- Search finds the candidates, also under other spellings of units, plurals and sizes (`searchWords`).
- The model (task `rerank`) names the item it thinks is meant, and gives proof: which words of the buyer stand on the item in another form, such as “yellow” for “YLLW” or “can liners” for “Trash Liner”. It also says which other items could be meant, and what the item says that the buyer did not and that may make it the wrong one.
- `checkPick` (`packages/vertical-packs/src/general.ts`) decides. Every word and number of the buyer has to be on the item or in a pair whose two sides are really there. A number only stands for the same number. A color, a size or a side is never another one, whatever the model says. No second candidate may fit with the same pairs. An open question of the model leaves the line to a person.
- A pair is proven when its letters show it (YLLW, yellow) or when it is a count (10/PKG, pack of 10). A pair that rests on meaning, such as “RTU” for “PRE-MIX”, is only the model's opinion, so a person confirms the item. The confirmed wording is remembered for that customer.
- What passes is filled in, and the line shows what was read as what. What does not pass is the first suggestion, with the reason: “Probably SYR-10, but the item does not say “20 ml””.
- An unknown part number, a retired item, a doubt of the model and anything the rules read as different still leave the line to a person.
- Without a model nothing changes: a line is filled in by part number, by equal wording or by the rules of a trade.

## What a company sells

- `general` is the pack for any products and the one a new workspace starts with (migration 0039). Workspaces that exist keep theirs.
- The packs for fasteners, pipe and electrical are extra rules for a list that is mostly one of these. In such a workspace, lines whose product the rules do not read go the way above, so one list can hold everything. This replaces the part of ADR-046 that said other goods are only matched by equal wording.

## The public site

- The home page is about any goods sold from a list of items. Its demo has no AI. It runs `checkPick` with a few written-down pairs, and says so.
- `frontend/src/site/reader.test.ts` holds each example on the page against the check.

## What was measured

Requests written from public purchasing lists and made-up lists of twelve industries. The model was the default of `rerank`, asked with the product's prompt but not through the product's own API call. Search was the product's.

| Set | Lines | Filled in, right | Filled in, another item | Not carried, rightly left |
| --- | --- | --- | --- | --- |
| Used while building | 364 (185 carried) | 107 | 0 | 179 of 179 |
| Held back, run once | 221 (143 carried) | 68 | 4 | 75 of 78 |
| Held back, with the final check | same answers | 57 | 2 | 77 of 78 |

The held-back set was judged once with the check as it was then. Two of its four misses were pairs that rest on meaning, and so the rule that a person confirms such pairs was made after it. The last row is therefore not an independent result. The two that remain are lines whose words do stand on the item that was filled in: “#15 Torx screwdriver”, and gloves in size L where the list had meant size S.

Where a line was left and the item is carried, the item was the first suggestion for 68 of 85 lines of the held-back set.

## Limits

- An item needs a name that says what it is. Goods that are designed or configured for each order are not covered.
- A short or very abbreviated item name leaves more lines open. That is on purpose: the check would rather ask.
