# ADR-031: An online acceptance makes an order for a person to check

**Status:** accepted.

## Decision

When a buyer presses "Accept", an order is made from the quoted lines and waits under Orders. Nobody's ERP is written
until a person approves it and writes it, as for a purchase order.

The same sale often arrives twice: the click, then the purchase order. A purchase order for the quote cancels an
acceptance order that has not been written. Once an acceptance order has been written, writing the purchase order as a
second sales order is refused.

## Consequences

A buyer who accepts and later orders something extra against the same quote needs the extra entered in the ERP by hand.
