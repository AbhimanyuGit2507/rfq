# ADR-037: Team, handing work around, and onboarding

**Status:** accepted.

## Context

A workspace per company, four roles and approvals were there. But a distributor with more than one person quoting could not work in
it: a request belonged to nobody until somebody took it, nobody was told that a quote waited for them, a leaver's work stayed with
them, and a new admin landed on an empty screen.

## Approaches considered

1. **Self-service sign-up with custom roles and several workspaces per person.** What general SaaS has. Rejected for now: customers
   are set up one at a time, and nobody at a 20-person distributor designs roles.
2. **Teams or queues that own customers.** Fits companies with many branches. Rejected for now: another layer to explain, and one rep
   per customer is how an ERP already keeps it.
3. **One rep per customer, four fixed roles, a guided setup.** Chosen.

## Decision

- A customer can have a sales rep (`customers.owner_user_id`, also a column in the customer file). Their requests go to that person.
  Without one, everybody sees the request and the first to take it has it. Whoever adds a request by hand works on it.
- Handing over moves a person's open requests and customers. Blocking somebody, or making them someone who can only look, asks who
  takes over. The last admin cannot be blocked or lose the role.
- A quote goes to a manager for its margin, as before, or when its total is above the company's limit (`approval.total`).
- Telling people is one list of wordings (`packages/contracts/src/notices.ts`), used in the app and in the email. The email goes out
  only for what has not been seen after ten minutes, at most once an hour.
- An invitation shows who invited you, the company and what the role can do, signs you in, and can be sent again or taken back.
- Codes can be required of everyone. A person without one can then reach nothing except the screen that sets it up.
- Setup is counted from what is really there, not from boxes ticked. Email is done when a buyer's email has arrived, the first quote
  when it has been sent.
- The single sign-on endpoint is removed. It trusted a shared secret and no provider was ever connected to it, so it looked
  finished and was not. Real sign-on through Microsoft or Google is built when a customer asks for it.

## Consequences

Not there: single sign-on, custom roles, branches or teams, several workspaces with one screen, self-service sign-up. Plans came with ADR-038.
