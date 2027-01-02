# ADR-051: Fewer places

Status: accepted, January 2027.

## The problem

The product could do a lot, and each ability had brought its own page. An admin had 19 entries in the menu, four pages were about what buyers mean, approvals and follow-ups were listed twice, and setup had eight steps before the first quote. A person who signs up has one question: what do I do now?

## What we decided

**The menu names things, not abilities.** Setup while it is unfinished, Today, Requests, Orders, Customers, Items, Reports, Settings. What belongs to one of them is a tab there, and a tab is shown only to who may use it. A rep has five entries. Old addresses lead to the new ones. The list is in `frontend/src/lib/places.ts`, and a test holds each role to it.

**Setup is three steps:** add your items, try a real request, get your emails in. They are in the order in which a person believes the product: first with their own items and their own request, and only then with their mailbox. Company details, team, customers and approval rules are offered after that, each with what it is good for and how long it takes. None of them holds up a quote. A workspace can be made without knowing the address buyers write to.

**One place to act.** A request has one button at the bottom, which says what is left, sends to a manager, or sends to the buyer. Approvals and follow-ups are tabs of Requests.

**The product reads first and asks later.** An import shows how the file was read, as a table of the first rows. Columns are only asked for when something needed is missing. The trade is offered when the items look like one, and not asked.

**A suggestion needs a reason.** Search always finds something, so a flat washer was offered for trash liners. An item without one word or size of the line is now suggested only if it is near in meaning: a distance of 0.3 at most. On 240 real lines 99 of 100 right items are within it, and things of another kind mostly are not. An item that is only among the nearest needs at least one word in common. If nothing is left the page says that none of the items resembles the line.

**Plain words.** "Items", not "catalog". "Buyer wording", not "aliases", "cross-references" and "parts knowledge". Explanations that only matter to some are behind "More options".

## What was removed

Connectors that were never finished (QuickBooks Online, NetSuite, Acumatica, Business Central), the partner address, unused flags and the separate price floor of the workspace that nothing read any more. The pages of a workspace no longer show the state of the server or the number and cost of AI calls: a customer pays for requests, and the operator sees the rest in the super admin panel. An ERP comes back when somebody needs it and it can be tried.

## What this costs

- People who knew the old places have to look once.
- There is no sign-up without us yet. The operator makes the workspace, in one short form that a pilot request fills in.
