# ADR-032: Odoo is asked for its own prices, and its address is checked

**Status:** accepted

## Context

Odoo is the second ERP this app connects to, after QuickBooks Desktop. Its price lists can hold fixed prices,
percentages and formulas, start at a quantity, and be built on one another. Some distributors run Odoo themselves,
so its address comes from the customer.

## Decision

- **Prices are not worked out here.** The connector makes the call Odoo's own order screen makes when someone picks an
  item (`sale.order.line` `onchange`). It saves nothing and gives the price Odoo would use. It is asked once for one
  piece and once for every quantity at which a rule on the customer's price list may start. The quote then uses the
  price for the quantity asked for.
- **A price list in another currency gives no price**, because the app quotes in one currency.
- **An order is written in steps that can be repeated.** The empty order is made under our own external id, which Odoo
  keeps unique, then its lines are set as a whole, then a sales order is confirmed. An order without lines, or one that
  was not confirmed, counts as not written, so the next attempt finishes it.
- **The address must be https and on the public internet.** It is checked when the connection is made, so a name that
  changes its address later is caught as well, and redirects are not followed. `ERP_ALLOW_PRIVATE_HOSTS=true` lifts
  this for an installation that runs beside its ERP and serves one company. Never set it where several companies share
  the installation: any of their admins could then reach addresses inside the network.
- **Tests replay saved answers of real Odoo 18 and 19 servers.** `packages/connectors/src/__tests__/odoo.test.ts` says
  how to save them again.

## Consequences

- Each item costs one call for its price and one for each quantity step, four at a time.
- Version 17 is accepted but has not been tested. Older versions are refused.
- A price list that is not in effect in Odoo is not used here either.
- The ship-to is written as a note on the order, not as a delivery address, because Odoo wants an address record.
- When an ERP is connected, customers with the same name and items with the same part number that were here before are
  taken over, so their history stays. A name that appears twice on either side is left alone.
