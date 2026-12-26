# ADR-039: A copy of the ERP's records, and exception reports on it

**Status:** accepted.

## Context

Counterdesk only knew items, customers and prices. Bills entered twice, deliveries nobody invoiced and prices that stayed put while
the cost rose sit in the ERP's invoices, bills and orders, and nobody has the time to compare them.

## Approaches considered

1. **Ask the ERP at the moment of a question.** Always current. Rejected: QuickBooks Desktop answers only when its Web Connector calls,
   and a comparison over a year would load the ERP during the working day.
2. **Let an AI look for what is odd.** Rejected: it could not prove a finding, and would miss or invent some.
3. **Keep a copy, read a little at a time, and check it with fixed rules in SQL.** Chosen.

## Decision

- Reading records is off until an admin turns it on. It covers invoices, credit memos, bills, sales orders, purchase orders, receipts and
  deliveries, from QuickBooks Desktop and Odoo. Nothing is written back.
- The copy is in `erp_documents` and `erp_document_lines`, under the same row-level security as everything else. It
  goes when somebody turns the reading off, and when the workspace is deleted. The export leaves it out, because the records are in the ERP.
- Ten checks run after each sync (`modules/money`). Each finding names the documents and the sum that led to it. An amount says what it
  is, such as billed above PO price or at cost. Amounts of different reports are never added together.
- In the app these are the exception reports, under Exceptions, with the names an ERP user knows (duplicate bills, shipped not invoiced, dead
  stock). Nothing is called lost: an exception is something to review. They come second to quoting, on the website as well. In the code
  they are still called money checks and findings.
- A finding that a person has settled stays settled. One that no longer holds closes by itself.
- Managers and admins see the findings. Reps do not, because they show cost, except for the ones a manager gives them (ADR-041).

## How it was tested

`packages/eval/src/trading-history.ts` makes a trading history for the invented company and plants a known number of mistakes of every
kind in it, next to look-alikes that are in order. `money.integration.test.ts` expects every planted mistake, and nothing else, to be
found. It runs against the QuickBooks stand-in, and against a real Odoo server when `ODOO_TRADE` names one (the head of the test says how).

## Consequences

The mistakes were planted by the people who wrote the checks. How many real ones the checks find, and how many findings a real company would
call wrong, is not known until a company runs them. Reading from a real QuickBooks company file is untested as well.
