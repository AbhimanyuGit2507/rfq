# ADR-026: One guard decides who can open a request

**Status:** accepted.

## Context

A rep limited to their own requests did not see others in the list, but could open them by address. Each controller
would have had to repeat the check, and a new one could forget it.

## Decision

`RequestVisibilityGuard` runs on every route with an id. It works out which request the id belongs to and refuses it
with 404 when the rep may not see it. A route whose id is about something else is named in `NOT_ABOUT_A_REQUEST`. A
test walks through all routes and fails when one is in neither group.

Reps see their own requests and those nobody has taken. A reply or purchase order belongs to the owner of its quote.
The setting `rep_view_all` turns the limit off.

## Consequences

A new route with an id cannot ship without this decision. Lists still filter in their own query.
