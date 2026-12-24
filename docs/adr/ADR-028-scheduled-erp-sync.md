# ADR-028: The ERP is read on a schedule, prices included

**Status:** accepted.

## Context

Items and customers were read only when someone pressed a button, and price levels never. A quote made while QuickBooks
was off used the list price.

## Decision

- Changes are read every hour. A full read, which finds deleted items, runs weekly at night in the distributor's time
  zone, or by day once it is two days late.
- Price levels are stored as rules with source `ERP_IMPORT` and replaced as a whole. They apply after any price agreed
  in the app for that customer and before the discount for everyone. A live price agreed with the customer in the ERP wins over all of these. The ERP's
  standard price, which everyone pays, comes after any price agreed with the customer.
- One sync runs at a time per tenant, from reading to saving. A second one waits up to 20 seconds.

## Consequences

A stored price can be an hour old, or older while QuickBooks is off. The line still says that prices are not live.
