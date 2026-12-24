# ADR-025: A quote version keeps the ERP prices it was priced with

**Status:** accepted.

## Context

Live ERP prices were fetched when a quote was drafted and then thrown away. Any later edit repriced every line from
the local catalog copy, so changing a quantity could silently replace a contract price with list price.

## Decision

`quote_versions.live_snapshot` stores the prices, costs and stock the version was priced with. Edits reuse it.

- Adding or swapping an item fetches that item's price and adds it to the snapshot.
- Changing the customer fetches a new snapshot, because prices belong to a customer.
- A line whose item is missing from the snapshot is marked `PRICES_NOT_LIVE` on its own.
- A price typed by a rep or taken from a vendor quote stays as entered.

The snapshot can only change while the version is open. Approval freezes it with the rest of the version.

## Consequences

Every number on a sent quote can be traced to the ERP response it came from. A snapshot can go stale on a quote left
open for days; "Refresh live prices" replaces it.
