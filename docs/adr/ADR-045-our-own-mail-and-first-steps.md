# ADR-045: Our own mail through Amazon SES, updates only with consent, and an example to start with

Status: accepted, December 2026

This is about mail from Counterdesk itself. Quotes go out from the rep's own mailbox and do not pass through here.

## Sending

- Amazon SES is used through its own interface when `SES_REGION` is set, and `SMTP_URL` otherwise. Both go through the same mail library, so a mail looks the same either way.
- SES reports bounces, complaints and deliveries to `/v1/webhooks/ses` through SNS. A message counts only when it comes from our topic and Amazon's signature is right. Certificates and confirmations are read from Amazon's SNS addresses only.
- An address that does not exist, or whose owner marked a mail as spam, gets no more alerts, reminders or updates. The list holds a hash of the address and not the address. A later delivery takes a bounced address off the list. A mail that a person asks for at that moment, such as an invitation or a new password, is still tried.
- The Team page shows when our mail to somebody came back, so an admin can correct the address.

## Product updates

- Nobody gets them without asking and confirming from their own mailbox. The box on the pilot form is empty, and having an account is not consent.
- What people agreed to is kept with the exact words, the place and the time. Unconfirmed addresses are deleted after 30 days.
- The answer to a request is the same for every address, so the form does not tell who is on the list.
- Links in the mails carry their key after `#`, so that it is not in server logs, and need a click on the page, because mail scanners open links.
- Each update has the postal address, a link to stop, and the headers for the stop button of mail programs. Without company name and address none can be sent.
- Sending keeps a row for each person and claims it before it sends. After a crash somebody may miss an update, and nobody gets it twice.
- There is no tracking of opens or clicks.

## The first days of a customer

- `tenant_settings.onboarding` holds which steps were skipped, the example, and how many reminders went out. Which steps are done is still worked out from the data and is not kept.
- The example is a made-up request with made-up items that goes through the same reading, matching and pricing as a real one. Its items and its customer have a number that begins with `sample:`. It counts for no step, and it is switched off as soon as real items come in from a file or an ERP, so that a made-up item can never be offered to a buyer.
- At most two reminders are sent, on working days, and only while a step is open that nobody skipped.
