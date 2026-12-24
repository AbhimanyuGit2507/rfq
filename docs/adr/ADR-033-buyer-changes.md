# ADR-033: A buyer's answer to a quote is a change to that quote

**Status:** accepted

## Context

"Can you do 300 instead of 200?" became a request of its own with an empty draft, and the rep made the change by hand.

## Decision

- **An email that answers a quote in words alone is read against the lines of that quote** (`read_changes`). A file with
  it, a purchase order, or a new request written in an old thread is read as a request, as before.
- **The model only finds the change.** A quantity counts when the buyer wrote that number. A line has to be on the quote,
  and two different wishes for one line cancel out. Everything else is shown to the rep in the buyer's words.
- **Nothing changes until a rep says so.** Then all changes go in or none. A quote that was approved or sent gets a new
  version, which is priced, checked and approved like any other.
- **Items to add go through the same matching as a request.** An unclear one waits as an open line.
- If the quote has changed since the buyer answered, the changes are refused and the rep makes them on the quote.

## Consequences

- An answer costs one more model call.
- An answer without a change to the items, such as a question about lead time, waits for a rep and makes no quote.
