# ADR-046: Rules for each industry, and care for the ERP connection

Status: accepted, December 2026. ADR-047 adds rules for any products and makes them the usual choice.

## What a company sells

- There are rules for fasteners, for pipe, valves and fittings, and for electrical supplies (`packages/vertical-packs`). A workspace has one of them. `150#` is a pressure class on a flange and a weight on a drum, so the rules are not mixed.
- The choice is offered at setup, in the import of items and in Settings. A sample of the items is read with each set of rules, and when another set reads most of them and more than twice as many, the catalog and setup pages say so. Nothing is switched without a person.
- What was read from an item is kept with the item, so a change of industry reads every item again in the background. What a person set by hand stays.
- Words that stand only beside a part number, such as the name of the maker "Ridge Union", are not facts about the item. An unknown part number beside a description without a product leaves the line to a person.

## The public industry pages

- `/fasteners`, `/pipe-valves-fittings` and `/electrical` run the same rules as the product, in the browser, on a made-up shelf. `frontend/src/site/reader.test.ts` holds every example on these pages against the rules, so a page cannot promise what the product does not do.
- The numbers on the pipe and electrical pages are those of `backend/test/trades.integration.test.ts`. The test fails when they are no longer true. The pages say that supplier and lines are made up.

## The ERP connection

- An admin can disconnect. The saved key is deleted. Items, customers and prices stay as they are.
- The admins are told when the ERP refuses the key, at most once a day, and when it was out of reach for three days. A computer that is off for a night is no news.
- What came from the ERP is kept apart from what people here entered. An update takes away an email domain only if the ERP gave it, and the result of a quote keeps the day on which it became known.
- An exception report that failed says so and shows the last good result. The other reports still run.
- A check of the connection that began before a disconnect cannot bring it back. Email domains are only taken away after a full read, because an hourly read does not have every job of a customer.

## Two things in one line

- "Pipe cap" is a cap. "Pipe with cap" and "flange and gasket" are two things, so such a line is left to a person.
- Products that a buyer tells apart have values of their own: one and two hole straps, LB, LL and LR bodies, liquidtight with and without metal, handy and device boxes, swing check valves. A general word on either side is asked about.
