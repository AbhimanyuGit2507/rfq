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
  keeps unique, then its lines are set as a whole, then a sales order is confirmed. An order without lines
  counts as not written. A sales order that was saved but not confirmed is unfinished: the person is told its number,
  and the next attempt sets the lines again, since they may have been corrected, and confirms it.
- **An id says where it is from.** Odoo numbers its records 1, 2, 3, which are also customer and part numbers in a
  distributor's files and ids in every other Odoo. In the app an Odoo id is `odoo:<server and database>:<number>`, and
  the connector takes no other for its own.
- **The address must be https and on the public internet.** It is checked when the connection is made, so a name that
  changes its address later is caught as well, and redirects are not followed. `ERP_ALLOW_PRIVATE_HOSTS=true` lifts
  this for an installation that runs beside its ERP and serves one company. Never set it where several companies share
  the installation: any of their admins could then reach addresses inside the network.
- **Units up to version 18 are shared by every item of a kind**, so there may be a box of 25 and a box of 100. The
  item's packaging in Odoo decides which one is its box, by name and size. Where none of them holds what the item's own
  box holds, or there are several and no packaging, "2 boxes" goes to a person, with the sizes there are.
- **Price checks run side by side, as many as `maxTenantConcurrency` allows.** Everything else in one distributor's ERP
  goes one at a time. A draft that finds the ERP busy steps aside and comes back for up to ten minutes. After that it
  is drafted at saved prices, with a warning that the customer's own prices may be missing.
- **Tests replay saved answers of real Odoo 18 and 19 servers.** `packages/connectors/src/__tests__/odoo.test.ts` says
  how to save them again.

## The dummy distributor

`packages/eval/src/dummy-distributor.ts` makes up a company: about 5,000 items named the way ERP lists name them, 200
customers, five price lists and 60 requests in buyers' words. It knows what each customer should pay, worked out apart
from the app. It has nothing of Odoo in it, so another ERP can be loaded with the same company.

`backend/test/odoo-distributor.integration.test.ts` loads it into an Odoo server and takes every request from email to
estimate and sales order, comparing each item, quantity and price, with answers lost and the connection cut on the way.
It needs a server whose database has the apps Sales and Inventory and an `admin` user with the password `admin`:

    ODOO_URL=http://127.0.0.1:8069/<database> npm run test:integration -w @cd/backend -- test/odoo-distributor

`ODOO_PRICE_DECIMALS=4` gives the company finer prices. `distributor.integration.test.ts` does the matching part without
an ERP, and runs with all the others.

## Consequences

- Odoo 19 adds up an order unrounded and the quote adds up its line totals, so the two can differ by a cent or two. An
  Odoo set to "Round per Line" does not have this.

- Each item costs one call for its price and one for each quantity step, four at a time.
- Version 17 is accepted but has not been tested. It may round a saved price to the decimals set for "Product Price", so
  that setting has to be at least as fine as the prices quoted. Older versions are refused.
- A price list that is not in effect in Odoo is not used here either.
- The ship-to is a note line on the order, saved together with the items, and not a delivery address, because Odoo
  wants an address record.
- When an ERP is connected, customers with the same name and items with the same part number that were here before are
  taken over, so their history stays. A name that appears twice on either side is left alone.
  An archived item never takes the history of one that is sold.
- Connecting again reads everything again. When it is another database, the items chosen for freight and other charges
  and the price levels read before are dropped.
