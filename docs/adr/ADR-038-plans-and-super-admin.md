# ADR-038: Plans, and the super admin panel

**Status:** accepted.

## Context

A plan was a word in a table. Nothing happened when a pilot ended, no payment could be matched to a workspace, a request that was read
twice was counted twice, and running the service meant commands on the server.

## Approaches considered

1. **A role above admin in the customers' own app.** Least code. Rejected: one mistake in a permission check would open every company,
   and the strongest account would share its sign-in with everybody else.
2. **An off-the-shelf admin tool on the database.** Rejected: it would go around the checks that keep companies apart, and show what
   nobody who runs the service needs to see.
3. **A panel of its own: own accounts, own sign-in, own table of what was done, counts instead of content.** Chosen.

## Decision

- Plans differ in how many requests they hold, never in what the product can do. The price list is one file
  (`packages/contracts/src/plans.ts`). The price and size agreed with a customer are written on their workspace, so a new price list
  changes nobody's contract.
- A request counts once for each 50 lines, however often it is read. Going above the plan stops nothing.
  What a pilot read is not counted against the paid plan that follows it in the same month.
- When a plan ends or a payment fails, everything works for 14 more days. After that the workspace is look-only: people sign in, look,
  download, hand over, help each other sign in and delete, and nothing else. Follow-ups, the ERP sync and the weekly email rest as
  well. Buyers can still accept a quote they have. Mail is kept unread, which costs nothing, and read when the plan runs again: up to
  200 emails an hour, and none once half of the day's reading limit is used, so that new mail comes first.
- Payment events come signed from Stripe and only move the end date and the state. Which plan it is and what it holds is decided in the
  panel. Events that arrive late, or that are about a subscription another one has
  replaced, are left out. A first payment that fails changes nothing, because that subscription never started.
- Operators live in the `platform` schema. Only `create-operator` on the server makes them. Password and authenticator code are always
  both needed, a sign-in ends after twelve hours, and ten wrong codes after the right password close the account for fifteen minutes.
- The panel shows counts, dates, the team's names and emails, and which step failed. It has no way to open a request, a quote, a customer
  or a price, and none to sign in as somebody else. Links for a new password go to the person's own address,
  and are shown in the panel only on a server without mail, never because an email failed.
- Everything that changes something is written to `platform.operator_events`. The application can add to that table and not change it.
- Pausing and deleting ask for the name of the workspace. Deleting waits 30 days.

## Consequences

Not there: charging extra requests by itself, self-service sign-up and card entry in the app, different rights among operators.
Support that needs to see a request has to ask the customer to share their screen.
