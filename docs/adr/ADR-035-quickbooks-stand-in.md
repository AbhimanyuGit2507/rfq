# ADR-035: QuickBooks is tested against a stand-in

**Status:** accepted.

## Context

QuickBooks Desktop runs only on Windows and needs a licence, and we reach it through Conductor, which needs an account.
We have neither to test with. Odoo can be run in a container, so its connection is tested against the real program (ADR-032).

## Decision

`backend/test/quickbooks-server.ts` answers in place of Conductor. It keeps to the rules in
[Conductor's specification](https://docs.conductor.is/api-ref/openapi.md): pages of 150 with a cursor, two lists that have
no pages and are cut off by a limit without a word, a list of ids that fails as a whole when one is unknown, the length
of a reference, five decimals in a rate, units that must belong to the item, and an external id that is used once.

`backend/test/quickbooks-distributor.integration.test.ts` takes the made-up company of ADR-032 from email to estimate
and sales order through it, with answers lost and the connection cut on the way. QuickBooks price levels know no
quantities, so the company has none there. `untidy-distributor.integration.test.ts` does the same with old
items, one product under two numbers, names cut off or misspelled, items without a price and customers entered twice.

`CONDUCTOR_LOG=<file>` saves every request and answer, to hold against the specification after a change on either side.

## Consequences

- This proves that we keep to what Conductor publishes. It does not prove what a real company file does beyond that:
  how long it takes, what its owner has set, or errors that are not in the specification. The first customer's file is
  still to be connected with a person watching.
