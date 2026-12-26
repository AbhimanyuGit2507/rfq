# Going live

One server runs the web app, the API, the worker and the document reader. PostgreSQL 16 with pgvector, Redis 7 and
S3 storage come from a provider, because backups and failover are their job.

## 1. Before the first start

1. Copy `infra/production.env.example` to `infra/production.env` and fill it in. Git ignores the file.
2. Redis: persistence on, `maxmemory-policy noeviction`. Jobs live there.
3. Storage: turn on object versioning. It is the backup of the emails and attachments. Add a lifecycle rule that removes
   older versions after 30 days, or what Counterdesk deletes stays there for good.
4. DNS: `SITE_ADDRESS` points to the server. The web container gets its certificate itself, so ports 80 and 443 have to be open.
   Behind another proxy, set three values: `SITE_ADDRESS=:80`, `TRUST_PROXY_HOPS=2`, and `TRUSTED_PROXIES` to the address
   range of that proxy (such as `10.0.0.0/8`). Without the last one every visitor counts as one, and they share one limit.

### Encryption

The database holds costs and margins, so its connection has to be encrypted unless it is on the same private network.

- `DATABASE_URL` and `ADMIN_DATABASE_URL` end with `?sslmode=verify-full`, `DATABASE_MIGRATE_URL` with `?sslmode=require&sslaccept=strict`.
  Then the certificate is checked too. `rediss://` in `REDIS_URL` does the same for Redis.
- Some providers sign with their own certificate. Download it as `infra/certs/ca.pem`, add `NODE_EXTRA_CA_CERTS=/certs/ca.pem`
  to `production.env`, and `&sslcert=/certs/ca.pem` to `DATABASE_MIGRATE_URL`. The backup takes
  `?sslmode=verify-full&sslrootcert=/path/to/ca.pem`.
- When the connection is not encrypted, the log says so at every start.

The app does not start when `DATABASE_URL` signs in as a superuser, or as any login that can read past the walls between customers.

## 2. Start, and every new version

```
export VERSION=$(git rev-parse --short HEAD)
docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml up -d --build
```

The `release` container runs first: roles (when `ADMIN_DATABASE_URL` is set), migrations, storage. The API and the worker
wait for it. If it fails they do not start, and `docker compose logs release` says why.

Building the images needs the internet, also `huggingface.co` for the 67 MB model that orders suggestions. Its checksum is
fixed in `infra/Dockerfile.sidecar`. Running it needs no outside host: the model works on this server.

After the first start, empty `ADMIN_DATABASE_URL`, `CD_APP_PASSWORD`, `CD_MIGRATOR_PASSWORD` and `CD_BACKUP_PASSWORD`.

`VERSION` names the images, so every earlier version stays on the server. `docker images counterdesk-backend` lists them. To go back:

```
VERSION=<the earlier one> docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml up -d --no-build
```

Migrations stay, and the earlier version works with them. Delete images older than the last few now and then.

A new version waits for the job that is running, two minutes at most. None of the containers runs as root. Memory is limited:
the API to 1 GB and the worker to 2 GB, or what `API_MEMORY` and `WORKER_MEMORY` say.

## 3. Mail coming in

1. In Postmark, make an inbound stream and point the MX record of `INTAKE_DOMAIN` at `inbound.postmarkapp.com`.
2. Set its webhook to `https://inbound:<INBOUND_MAIL_WEBHOOK_SECRET>@<SITE_ADDRESS>/v1/webhooks/inbound-mail/postmark`.
3. Tick "Include raw email content in JSON payload". Without it nothing is accepted.

Another provider can post the raw message to `/v1/webhooks/inbound-mail` instead, signed with the same secret.

## 4. The super admin panel

It is at `/super-admin` and has its own sign-in. Customers' accounts do not open it, and its accounts do not open a customer's
workspace. Make the first account on the server, and one for each person who needs it:

```
docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml exec api \
  node backend/dist/scripts/create-operator.js --email you@your-domain.example --name "Your name"
```

It prints a password and the key for an authenticator app, once. Both are always needed. Run it again for a new password and key,
or with `--block` to take the access away. A sign-in ends after twelve hours.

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

## 5. A new customer

Use **Add a customer** in the panel. The same can be done on the server:

```
docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml exec api \
  node backend/dist/scripts/create-workspace.js --name "Bolt Barn" --admin-name "Lee" \
  --admin-email lee@boltbarn.example --buyer-address quotes@boltbarn.example --timezone America/Chicago --plan pilot
```

It prints the intake address. The admin gets an invitation by email, or the command prints the link when `SMTP_URL` is empty.
The invitation works for seven days. From there the app leads them through **Setup**: company details, items, an old email to
try, customers and their reps, approval rules, the team, buyer mail, first quote.

**Buyer mail.** The customer keeps their mailbox and has a copy sent to the intake address. Setup has text to pass on to whoever
looks after their email:

- Microsoft 365: a mail flow rule that adds the intake address as a Bcc recipient. New rules start switched off.
- Google Workspace: a Routing rule that adds the intake address as another recipient.

An ordinary forward replaces the sender, and then every request seems to come from the customer. Neither rule has been tried on a
real Microsoft or Google account yet. Do it together with the first customer, with the list in
[pilot-runbooks.md](pilot-runbooks.md), section 14. Setup marks the step done when the first email has arrived.

Mail to an intake address that no customer has is kept for 30 days. The panel lists the address under "Needs you", and the
people who can open the panel get an email, at most once a day.

**Alerts.** Assignments, approvals and buyer answers that nobody has seen after ten minutes are emailed, at most once an hour for
each person. That needs `SMTP_URL`.

## 6. The public site

The same web container serves the home page, `/pricing`, `/security` and `/privacy`. Before you send anybody there:

- Pilot requests are kept in the super admin panel for a year at most, and are also sent to `PILOT_REQUESTS_TO`, a mailbox somebody
  should read every day. While there is no such mailbox and nobody can open the panel, the home page says that pilots are not open.
  Send one request yourself and answer it.
- Read `/pricing` once more: those prices are a promise from the day the site is open. Set `SUPPORT_EMAIL`.
- `WEB_BASE_URL` is built into the pages for search engines and link previews. Build the web image again when it changes.
- Add the company's legal name and address to `frontend/src/site/PrivacyPage.tsx`, and let a lawyer read it and the security
  page. There are no terms of service, no data processing agreement and no support promise yet. A business will ask for them
  before it signs.
- `frontend/src/site/SecurityPage.tsx` describes what the code does. Change the page when the code changes.
- The photos and where they come from: `docs/photo-credits.md`.

## 7. Backups

- Turn on point-in-time recovery at the database provider, seven days or more.
- Every night, on another machine with the PostgreSQL 16 tools: `BACKUP_DATABASE_URL=… sh scripts/backup-db.sh /backups`.
  Sign in as `cd_backup`, with the password from `CD_BACKUP_PASSWORD`. It reads every customer and can change nothing, so no superuser
  is needed. The script keeps 14 days (`KEEP_DAYS`). It saves nothing and fails when the login cannot see all rows or the backup
  cannot be read back. Have the machine tell you when it fails.
- Every three months, restore the newest one into an empty database:
  `RESTORE_DATABASE_URL=… sh scripts/restore-db.sh /backups/<file>`, with the provider's admin login, which does not have to be a
  superuser. On another server run `scripts/create-db-roles.mjs` first. It prints the number of workspaces, requests and quotes.
  Every change to the code runs a backup and a restore like this in the automatic tests.
- Keep `TOKEN_ENCRYPTION_KEY` with the backups' owner, not with the backups.

## 8. Watch

- `https://<SITE_ADDRESS>/v1/health` answers 200 while the database and Redis do. `/v1/health/worker` answers 200 while the worker
  has been heard in the last four minutes, and 503 otherwise. Point an uptime check at both.
- When the worker has stopped, everybody who can open the super admin panel also gets an email, and the error tracker an event. That
  needs `SMTP_URL`, and an API that runs, so it does not replace the uptime check.
- Once a day these are deleted: sign-ins that ended 30 days ago, the AI's answers after 90 days, records of AI calls after 13 months,
  and mail to unknown addresses after 30 days. Customers' own mail, requests and quotes stay until they delete their workspace.
- **System** in the super admin panel shows the database, queues, storage, document reader and AI of all customers.
- Each workspace may use the AI for reading up to `LLM_DAILY_CALL_LIMIT` calls and `LLM_DAILY_USD_LIMIT` dollars a day, and the assistant up to
  `ASSISTANT_DAILY_CALL_LIMIT` and `ASSISTANT_DAILY_USD_LIMIT` (1,000 calls, 10 dollars). At the limit the assistant says so; reading goes on.
- Set `ERROR_TRACKING_DSN`. Failed jobs are under System in the app, with a button to run them again.
