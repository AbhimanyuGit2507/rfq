# ADR-042: Signing in with Google or Microsoft

**Status:** accepted.

## Context

Office staff have a Google or Microsoft account open all day. A separate password is one more to forget, and to reuse.

## Decision

- OpenID Connect with the authorization code flow, PKCE, a state and a nonce. The state works once, for ten minutes, and only in the browser that asked:
  a cookie is compared with it. So nobody can finish a sign-in in somebody else's browser.
- An account is known by the provider's own id: Google's `sub`, Microsoft's `tid` with `oid`. **Never by its address.** Addresses change hands, and an admin of
  any Microsoft tenant can write any address on an account ([Microsoft on this](https://learn.microsoft.com/en-us/entra/identity-platform/migrate-off-email-claim-authorization)).
- The first time, an address counts only if the provider answers for it: Google for `@gmail.com` and for the companies whose mail it runs (`hd` with
  `email_verified`, [Google on this](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)), Microsoft when `xms_edov` says that the domain was proven. Everybody else signs in with the password once and connects the
  account under Your account.
- Somebody invited can join with an account in place of a password. The invitation is still needed, and the address on the account has to be the invited one.
- Two-factor authentication here stays in force. So do a blocked account, a paused workspace and the end of a session after seven days.
- Connecting asks for the password, and the person gets an email about it. The last way in cannot be removed.
- The same client as for sending mail is used, with only `openid email profile`: signing in gives no access to mail.

## Consequences

Accounts are kept in `platform.linked_sign_ins`, reached only through functions. The id token is not checked against the provider's keys, as it comes from the
provider directly over TLS (OpenID Connect Core 3.1.3.7). A company cannot require one provider for everybody, and there is no SAML. Resetting a password does not
disconnect an account: the person sees and removes it under Your account.
