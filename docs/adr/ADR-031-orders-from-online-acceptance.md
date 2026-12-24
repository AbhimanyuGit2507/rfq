# ADR-031: An online acceptance makes an order for a person to check

**Status:** accepted.

## Decision

When a buyer presses "Accept", an order is made from the quoted lines and waits under Orders. Nobody's ERP is written
until a person approves it and writes it, as for a purchase order.

The same sale often arrives twice: the click, then the purchase order. A purchase order that names the quote cancels
an acceptance order that has not been written; one that only lists similar items cancels nothing. Once either order has
been written to the ERP, exported as a file, or may have reached the ERP, writing the other is refused. Revising a
quote cancels its unwritten acceptance order.

An accepted quote is written from the quote's own lines, so it matches what the buyer saw.

The buyer can give a PO number with the acceptance. It goes on the order, in its confirmation and into the ERP, so it
is held to the 25 characters QuickBooks has room for.

## Consequences

A buyer who accepts and later orders something extra against the same quote needs the extra entered in the ERP by hand.
