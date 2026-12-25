# ADR-036: The public site

**Status:** accepted.

## Context

Visitors without an account landed on the sign-in page. Search engines saw an empty page, and nobody could ask for a pilot.

## Decision

- The home, security and privacy pages live in `frontend/src/site` and are written to plain HTML files at build time. They work and
  can be read by search engines without the app. The app is a separate entry, `app.html`, and asks not to be indexed.
- The line checker on the home page runs the product's own rules. The part that decides whether an item fits (`decision.ts`,
  `evidence.ts`) therefore moved from the backend to `packages/vertical-packs`, with an entry for the browser: `@cd/vertical-packs/rules`.
  There is one set of rules, so the demo cannot promise something the product does not do. A test compares the page's examples with them.
- The pilot form goes on by email (`PILOT_REQUESTS_TO`) and, since ADR-038, is kept in the super admin panel for a year.
- Pages claim only what is built or measured, and say what is missing. Tests with an invented company are called that.

## Consequences

The pack's rules can be read by anybody who opens the page. They are standard sizes and grades, not a customer's data.
A second industry pack would be added to the site only if its demo needs it.
