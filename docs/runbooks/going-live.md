# Going live

One server runs the web app, the API, the worker and the document reader. PostgreSQL 16 with pgvector, Redis 7 and
S3 storage come from a provider, because backups and failover are their job.

## 1. Before the first start

1. Copy `infra/production.env.example` to `infra/production.env` and fill it in. Git ignores the file.
2. Redis: persistence on, `maxmemory-policy noeviction`. Jobs live there.
3. Storage: turn on object versioning. It is the backup of the emails and attachments.
4. DNS: `SITE_ADDRESS` points to the server. The web container gets its certificate itself, so ports 80 and 443 have to be open.
   Behind another proxy, set three values: `SITE_ADDRESS=:80`, `TRUST_PROXY_HOPS=2`, and `TRUSTED_PROXIES` to the address
   range of that proxy (such as `10.0.0.0/8`). Without the last one every visitor counts as one, and they share one limit.

## 2. Start, and every new version

```
docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml up -d --build
```

The `release` container runs first: roles (when `ADMIN_DATABASE_URL` is set), migrations, storage. The API and the worker
wait for it. If it fails they do not start, and `docker compose logs release` says why.

Building the images needs the internet, also `huggingface.co` for the 67 MB model that orders suggestions. Its checksum is
fixed in `infra/Dockerfile.sidecar`. Running it needs no outside host: the model works on this server.

After the first start, empty `ADMIN_DATABASE_URL`, `CD_APP_PASSWORD` and `CD_MIGRATOR_PASSWORD`.

To go back, check out the previous version and run the same command. Migrations stay.

## 3. Mail coming in

1. In Postmark, make an inbound stream and point the MX record of `INTAKE_DOMAIN` at `inbound.postmarkapp.com`.
2. Set its webhook to `https://inbound:<INBOUND_MAIL_WEBHOOK_SECRET>@<SITE_ADDRESS>/v1/webhooks/inbound-mail/postmark`.
3. Tick "Include raw email content in JSON payload". Without it nothing is accepted.

Another provider can post the raw message to `/v1/webhooks/inbound-mail` instead, signed with the same secret.

## 4. A new customer

```
docker compose --env-file infra/production.env -f infra/docker-compose.prod.yml exec api \
  node backend/dist/scripts/create-workspace.js --name "Bolt Barn" --admin-name "Lee" \
  --admin-email lee@boltbarn.example --buyer-address quotes@boltbarn.example --timezone America/Chicago
```

It prints the intake address. The admin gets an invitation by email, or the command prints the link when `SMTP_URL` is empty.
The invitation works for seven days. From there the app leads them through **Setup**: company details, items, an old email to
try, customers and their reps, approval rules, the team, buyer mail, first quote.

**Buyer mail.** The customer keeps their mailbox and has a copy sent to the intake address. Setup has text to pass on to whoever
looks after their email:

- Microsoft 365: a mail flow rule that adds the intake address as a Bcc recipient. New rules start switched off.
- Google Workspace: a Routing rule that adds the intake address as another recipient.

An ordinary forward replaces the sender, and then every request seems to come from the customer. Neither rule has been tried on a
real Microsoft or Google account yet. Do it together with the first customer, send one test email from an outside address, and
check that the request shows the right sender. Setup marks the step done when the first email has arrived.

**Alerts.** Assignments, approvals and buyer answers that nobody has seen after ten minutes are emailed, at most once an hour for
each person. That needs `SMTP_URL`.

## 5. The public site

The same web container serves the home page, `/security` and `/privacy`. Before you send anybody there:

- Set `PILOT_REQUESTS_TO` to a mailbox somebody reads every day. While it is empty, or `SMTP_URL` is, the home page says that
  pilots are not open. Send one request yourself and answer it.
- `WEB_BASE_URL` is built into the pages for search engines and link previews. Build the web image again when it changes.
- Add the company's legal name and address to `frontend/src/site/PrivacyPage.tsx`, and let a lawyer read it and the security
  page. There are no terms of service yet.
- `frontend/src/site/SecurityPage.tsx` describes what the code does. Change the page when the code changes.
- The photos and where they come from: `docs/photo-credits.md`.

## 6. Backups

- Turn on point-in-time recovery at the database provider, seven days or more.
- Every night, on another machine with the PostgreSQL 16 tools: `ADMIN_DATABASE_URL=… sh scripts/backup-db.sh /backups`.
  It keeps 14 days (`KEEP_DAYS`) and fails when the backup cannot be read back.
- Every three months, restore the newest one into an empty database:
  `RESTORE_DATABASE_URL=… sh scripts/restore-db.sh /backups/<file>`. It prints the number of workspaces, requests and quotes.
- Keep `TOKEN_ENCRYPTION_KEY` with the backups' owner, not with the backups.

## 7. Watch

- `https://<SITE_ADDRESS>/v1/health` answers 200 while the database and Redis do. Point an uptime check at it.
- The worker has the same check inside its container: `docker compose ps` shows it as healthy.
- Set `ERROR_TRACKING_DSN`. Failed jobs are under System in the app, with a button to run them again.
