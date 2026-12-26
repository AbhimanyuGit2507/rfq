# ADR-041: Limits and owners for exceptions, and a check of the ERP connection

**Status:** accepted. Extends ADR-039.

## Context

In the made-up distributor most exceptions were slow stock, which buries a duplicate bill. What is small for one company is not for another,
and an exception that nobody owns is not worked on. And before anybody relies on the reports, somebody has to compare what arrived with
the ERP's own figures.

## Decision

- Each report has an amount below which it stays silent, one limit of its own where it has one (days, percent, months), and can be turned off.
  `MONEY_LIMITS` in the contracts package holds the standard. A workspace stores only what it changed, so a better standard reaches the rest.
- Saving limits runs that report at once. Whatever no longer counts disappears from Open, and what people resolved or dismissed stays. A lock per workspace and
  report makes sure that an hourly check which started earlier cannot finish later with the old limits. Nobody is alerted about it.
- Managers assign one exception, or all open ones of a report, to one person, who is told once. Reps have the permission `money:assigned`: they see and
  settle only what was given to them. An exception shows cost, so assigning it shows that cost. For everything else the answer is the same as for something that does not exist.
- Exceptions move along when somebody's work is handed over or their access ends.
- The weekly email names the open and new exceptions by report, and how many belong to the reader.
- The connection check (`modules/erp/erp-check.service.ts`) lists response times, counts, gaps, and invoices and bills per month for a year. It only reads. It has no
  names and no single prices, so that it can be sent to whoever helps with the set-up.
- Two readings of the records can overlap. Each keeps the months the other has finished.

## Consequences

A limit applies to the whole company and not to one person. Resolving is still by hand: the app writes nothing back about an exception.
The connection check compares nothing by itself, because the ERP's reports are not readable through the connection. A person holds the two lists side by side.
