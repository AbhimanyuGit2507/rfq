# ADR-030: Quotes are sent from the rep's own mailbox

**Status:** accepted.

## Decision

A rep connects Gmail or Microsoft 365 with a send-only permission. The app sends the quote, with its PDF, through that
provider, so the email comes from the person the buyer already writes to and answers go back to them. There is no shared
sending domain. Tokens are encrypted and are left out of exports.

Nothing is sent without a person pressing a button. Each send carries a key from the page, and the same key never sends
twice. After a timeout or a server error the provider may still have the email, so the app says so and will not send it
again under the same key. A quote is marked sent only after the provider takes the email.

## Consequences

The app cannot read mail, so replies by email are still found through the forwarding address. The server operator has to
register an application with each provider; until then the app offers copy and paste. Google reviews applications that
ask to send mail before strangers can use them, which takes weeks.
