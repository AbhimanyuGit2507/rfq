# ADR-027: Only tables with drawn lines are read as tables

**Status:** accepted.

## Context

Tables without lines were guessed from the position of words. The guess cut words in half ("304 stainless" became
"30"), and any page with a table lost the text around it.

## Decision

The PDF reader takes a table only where lines are drawn. Everything else on the page, unlined tables included, is read
as text, row by row. HTML emails follow the same idea: cells of a row stay on one line, separated by ` | `.

## Consequences

Nothing on a page is skipped, and no value is cut. Unlined tables depend on the language model to see the columns.
