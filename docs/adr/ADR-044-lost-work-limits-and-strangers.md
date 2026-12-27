# ADR-044: Lost work comes back, limits hold requests, strangers prove who they are

Status: accepted, December 2026

## Lost work

A request moves on by jobs in Redis, and PostgreSQL knows only the last step that finished. When Redis is restored from an older copy, requests stay where they are and nothing says so.

- Every ten minutes `RecoveryService` looks for accepted mail without a row and for requests that wait without a job, and queues their next step. It runs on a timer of its own, because a scheduled job would be lost together with the others.
- Job ids are fixed for each step, so looking twice, or from two workers, runs nothing twice.
- After three tries in a day the request is shown as failed, so that a person looks at it.
- The file name of a stored email ends with the id of its mailbox, so an email can be read from the storage alone. Files stored before this change lack it and are not found this way.

## Limits

- A request over the day's limit is held (`limit.reached`) and not failed. It is read as soon as there is room.
- There is one limit for all workspaces together, and one for each request. A model without a known price counts at the highest price we know.
- Answers of the model are kept until a request has been read to the end, so a retry pays only for what is missing.

## Strangers

- A quote number in an email proves nothing: numbers follow each other. An email is tied to a quote when its sender asked for it, answers in that conversation, or belongs to that customer.
- When the receiving mail server says that an email is not from the address it names, the rep sees a warning. A pass is not shown, because a sender can write one into an email.
- More than sixty emails an hour from an address that is no customer's are kept unread, and a person can have them read.

## Purchase orders

An order is compared with the version the buyer was sent. A newer version, an acceptance online, or a quote made for somebody else is a difference that a person settles. An approved order stays on the list until it is in the ERP, or was saved as a file.
