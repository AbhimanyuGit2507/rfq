# Running the server

What to do after the first day. Setting it up is in [going-live.md](going-live.md).

## A new version

Get it with `git pull` or `git checkout <version>`, then:

```
sh scripts/server.sh start
```

It builds the version that is checked out and prepares the database: roles (when `ADMIN_DATABASE_URL` is set), migrations, storage. Only
then does it replace the containers, and it waits until each one answers. Until that moment the earlier version runs. If the database
step fails, nothing is replaced.

The script knows the files and the version, so other commands go through it too, from any shell:

```
sh scripts/server.sh ps
```

```
sh scripts/server.sh logs --tail 100 worker
```

**There is a short gap.** One server runs one API, so for about 10 to 30 seconds the pages do not load while it is replaced. Mail is
not lost: the mail provider delivers it again. The worker first finishes the request it is reading, two minutes at most. Do it outside
the working hours of your customers.

Building the images needs the internet, also `huggingface.co` for the two models that find and order suggestions (346 and 67 MB). Their checksums are
fixed in `infra/Dockerfile.sidecar`. Running it needs no outside host: the models work on this server.

The app does not start when `DATABASE_URL` signs in as a superuser, or as any login that can read past the walls between customers.

None of the containers runs as root. Memory is limited: the API to 1 GB and the worker to 2 GB, or what `API_MEMORY` and `WORKER_MEMORY` say.

### Going back

Every version that was started stays on the server as images. `docker images counterdesk-backend` lists them.

```
sh scripts/server.sh back <version>
```

This does not touch the database, so it also works after a failed release. The database keeps what the newer version added. For that to
work, a migration may only add. What it makes unnecessary is removed by a later version, once nobody would go back past it. Some
migrations up to `0030` did remove things, which was fine because no installation existed. Do not go back past the first version you started.

Delete images older than the last few now and then: `docker image rm counterdesk-backend:<version>`, and the same for `-sidecar` and `-web`.

### When the database step fails

The earlier version still runs, so there is time. The last lines of the output name the migration and the reason.

1. Each migration is all or nothing, so a failed one has left nothing behind. It is only written down as failed, and that stops every later one.
2. Solve the reason: usually a lost connection, a full disk or a missing right. If the migration itself is wrong, a corrected version is needed.
3. Mark it as undone, then start again:

```
sh scripts/server.sh run --rm --no-deps release node node_modules/prisma/build/index.js migrate resolve --rolled-back <name of the migration>
```

```
sh scripts/server.sh start
```

### Renewing what the images are made of

The base images and every package have fixed versions, so the same code always makes the same image. That also means that security fixes
do not come by themselves. Once a month: raise the numbers in the `FROM` lines of `infra/Dockerfile.*`, run `npm audit` and
`npm update`, and renew the list for the document reader:

```
docker run --rm -v "$PWD/sidecar:/s" python:3.12-slim sh -c 'pip install -q -r /s/requirements.txt && pip freeze > /s/requirements.lock'
```

The automatic checks then build the images, start them the way this page says, let a migration fail and go back.
`sh scripts/check-production.sh` does the same on any machine with Docker and without an `infra/production.env`.

## Mail going out

Counterdesk itself sends invitations, new passwords, alerts, setup reminders and product updates. Quotes go out from the rep's own
mailbox and are not affected. Any mail account works through `SMTP_URL`. With Amazon SES Counterdesk also learns which addresses do
not exist and who marked a mail as spam, and stops sending them alerts, reminders and updates. To set up SES, all in one region:

1. **Domain.** Add your domain as an identity with Easy DKIM and put the three CNAME records in your DNS. Set a custom MAIL FROM domain
   too, such as `bounce.your-domain`, and add a DMARC record (`v=DMARC1; p=none; rua=mailto:...`) if there is none.
2. **Production access.** A new account is in the sandbox and may only write to addresses you verified. Ask Amazon for production
   access in the SES console. Describe both kinds of mail: account mail, and updates that people confirm from their own mailbox.
3. **Topic.** In SNS, make a standard topic, for example `counterdesk-mail`, and put its ARN in `SES_SNS_TOPIC_ARN`.
4. **Configuration set.** Make one, and add an event destination that sends **Bounce**, **Complaint** and **Delivery** events to the topic.
   Do not choose Open or Click: they put tracking into the mails, and the privacy page says that there is none. Put its name in
   `SES_CONFIGURATION_SET`.
5. **Sending.** Make an IAM user, or a role for the server, that may only do `ses:SendEmail` and `ses:SendRawEmail`, and set `SES_REGION`, the two keys (not for a
   role) and `MAIL_FROM`. Restart.
6. **Events.** Now add an HTTPS subscription to the topic with the address `https://<SITE_ADDRESS>/v1/webhooks/ses`. Counterdesk confirms it
   by itself: within a minute the subscription has to say "Confirmed". Messages of another topic or without Amazon's signature are refused.
7. **Try it.** Invite a user with the address `bounce@simulator.amazonses.com`. The Team page has to say that the mail came back. Then invite
   a real address of yours and look at the mail's headers: SPF, DKIM and DMARC have to say "pass".

This has been tested against a server that behaves like SES and SNS, not against Amazon itself yet. Steps 6 and 7 are that test.

**Product updates.** People ask for them in the footer of the site, on the pilot form (the box is empty until they tick it) or under
**Email** in their account, and get them only after they confirm from their own mailbox. Write and send them under **Updates** in the super admin
panel. That page says what is missing: the law in the US asks for a postal address in each, so nothing goes out without `COMPANY_NAME` and
`COMPANY_ADDRESS`. Each has a link and a button to stop, which work at once. Use a subdomain of its own for `UPDATES_FROM`, verified in SES
as well, so that complaints about updates do not harm invitations and new passwords. Keep complaints below 0.1 percent.

**Alerts.** Assignments, approvals and buyer answers that nobody has seen after ten minutes are emailed, at most once an hour for
each person. That needs a mail account.

## The super admin panel

It is at `/super-admin` and has its own sign-in. Customers' accounts do not open it, and its accounts do not open a customer's
workspace. Make an account for each person who needs it with the command in [going-live.md](going-live.md#2-start). Run it again for a new password
and key, or with `--block` to take the access away. A sign-in ends after twelve hours.

In the panel: every customer with their plan, use and state, what needs somebody today, pilot requests from the site, whether each
part of the system works, and a log of what was done. It shows no requests, quotes, buyers or prices.

**Plans.** `packages/contracts/src/plans.ts` is the price list for the site, the app and the panel. Change it there and build again;
customers keep the price written on their own plan. A plan that ran out, or whose payment failed, works for 14 more days. Then
people can only look and download. Their buyers' mail is kept, and read when the plan runs again.

**Payments.** Without Stripe, use "Mark as paid" for each payment. With it:

1. Make the customer and their subscription in Stripe, with the price that was agreed.
2. Add a webhook to `https://<SITE_ADDRESS>/v1/webhooks/billing` for `invoice.paid`, `invoice.payment_failed`,
   `customer.subscription.updated` and `customer.subscription.deleted`, and put its secret in `STRIPE_WEBHOOK_SECRET`.
3. Write the customer's number (`cus_…`) on their plan in the panel. From then on payments move the last day, and a failed one starts
   the 14 days.

Requests above the plan are counted, not charged. From the first of the month the panel says under "Needs you" how much to add to whose
invoice in Stripe. It says so all month, so write what you billed in the note on the customer's page. The amount uses the plan as it is
now: bill before you change a plan. This has only been tried with made-up events,
not with a real Stripe account. Do the first one in Stripe's test mode.

## The public site

- `frontend/src/site/SecurityPage.tsx` describes what the code does. Change the page when the code changes. It says that a link for a new
  password only goes to the person's own email, which is true once a mail account is set.
- The photos and where they come from: `docs/photo-credits.md`.

## Backups

The set-up is in [going-live.md](going-live.md#5-backups-before-the-first-customer). `cd_backup` reads every customer and can change nothing, so no
superuser is needed. `backup-db.sh` saves nothing and fails when the login cannot see all rows or the backup cannot be read back. The admin login for
a restore does not have to be a superuser. Every change to the code runs a backup and a restore in the automatic tests.

### When something is lost

**Moving to a restored database.** Stop the app with `sh scripts/server.sh stop api worker`, so that nothing is written to the old one. Restore into a new
database, put its address in `DATABASE_URL` and `DATABASE_MIGRATE_URL`, and run `sh scripts/server.sh start`. Mail that came in after the
backup is still in the storage: emails from the last three days that the database does not know are read again within 20 minutes. Quotes that
were sent after the backup are gone from the app, so look in the reps' mailboxes. Then do section 8 of [pilot-runbooks.md](pilot-runbooks.md).

**Bringing back a file.** With versioning on, a deleted or overwritten file is still there as an older version. In the provider's console, or
with `aws s3api list-object-versions --bucket <bucket> --prefix <path>`, find it and copy that version over the current one. Every path
holds the id of the workspace, so one customer's files can be brought back alone.

**If Redis loses its data,** nobody has to do anything. Every ten minutes the worker looks for mail and requests that no job is left for and queues them
again. Sign-ins and reminders to buyers are kept in the database and go on.

## Watch

- `https://<SITE_ADDRESS>/v1/health` answers 200 while the database and Redis do. `/v1/health/worker` answers 200 while the worker
  has been heard in the last four minutes, and 503 otherwise. Point an uptime check at both.
- Everybody who can open the super admin panel gets an email, and the error tracker an event, when
  - the worker has stopped, or has started five times within a quarter of an hour,
  - the document reader or the file storage has not answered for three minutes,
  - the AI provider refuses the key or the account has no credit left,
  - requests have waited for more than half an hour, or ten have failed within an hour,
  - a customer, or all of them together, have used up the AI limit of the day.

  Each comes at most once a day. That needs a mail account, and an API that runs, so it does not replace the uptime check.
- Once a day these are deleted: sign-ins that ended 30 days ago, the AI's answers after 90 days, records of AI calls after 13 months,
  and mail to unknown addresses after 30 days. Customers' own mail, requests and quotes stay until they delete their workspace.
- **System** in the super admin panel shows the database, queues, storage, document reader and AI of all customers.
- Each workspace may use the AI for reading up to `LLM_DAILY_CALL_LIMIT` calls and `LLM_DAILY_USD_LIMIT` dollars a day, and the assistant up to
  `ASSISTANT_DAILY_CALL_LIMIT` and `ASSISTANT_DAILY_USD_LIMIT` (1,000 calls, 10 dollars). At the limit the assistant says so; reading goes on.
  All customers together stop at `LLM_TOTAL_DAILY_USD_LIMIT` (300 dollars). Requests above a reading limit are kept and read by themselves
  when there is room again. A model without a known price counts as the dearest one we know.
- One request may use `LLM_REQUEST_CALL_LIMIT` calls (300), and an address that is no customer's gets `SENDER_HOURLY_LIMIT` emails an hour read (60).
  Later ones are listed as failed, with a button to read them.
- The log has one line for each call to the API, with the route, the answer and the time it took, and no content. `LOG_LEVEL=warn` leaves them out.
  An error has the route, the workspace and the place in the code.
- Set `ERROR_TRACKING_DSN`. Failed jobs are under Settings, Activity in the app, with a button to run them again.
