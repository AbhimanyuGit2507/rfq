# Going live

One person can do this in one sitting, from top to bottom. One server runs the web app, the API, the worker and the document reader.
The database, Redis and the file storage come from a provider, because backups and failover are their job.
Everything after the first day is in [running.md](running.md).

## 1. What to get first

Open these accounts before you start. Domain changes and a new mail account can take a day.

| What | What to choose | What you need from it |
|---|---|---|
| **Server** | Linux, 4 processors, 8 GB of memory, 60 GB of disk. Docker Engine with Compose 2.24 or newer, git, curl, openssl. Ports 80 and 443 open | Its public address |
| **PostgreSQL 16** | With pgvector, 60 or more connections, point-in-time recovery of 7 days or more, and an alarm for a full disk | The address of the admin login, direct and not through a pooler |
| **Redis 7** | 1 GB, persistence on, `maxmemory-policy noeviction`. Jobs live there | Its address |
| **S3 storage** | Browsers have to reach it, because uploads go straight to it. Make a bucket and turn on **versioning**: it is the only backup of emails and attachments. Add a rule that removes older versions after 30 days, or what Counterdesk deletes stays for good | Address, region, bucket, two keys |
| **Domain** | A record for the site, such as `quotes.your-domain.com`, to the server. MX record for buyers' mail, such as `in.quotes.your-domain.com`, to `inbound.postmarkapp.com` | Both names |
| **Postmark** | An inbound stream. It receives buyers' mail | Nothing yet |
| **AI provider** | OpenAI, Anthropic, Gemini or Groq, with credit and a spending limit there | An API key |
| **Mail account** | For invitations, new passwords and alerts. Any account with SMTP. Without one you pass links on by hand, and nobody gets an alert. For Amazon SES see [running.md](running.md#mail-going-out) | Server, user name, password |
| **A second machine** | For the nightly backup, with the PostgreSQL 16 tools | |
| **Password manager** | For the settings and the first sign-in | |

## 2. Start

Get the code onto the server with a key that can only read: make one with `ssh-keygen`, add the public half to the repository as a deploy
key, and `git clone` it. Then, in its folder:

```
sh scripts/server.sh init
```

It asks for what is in the table, makes every password and secret itself, and writes `infra/production.env`. You can stop and run it again:
it only asks for what is still empty. To change a value later, edit the file.

```
sh scripts/server.sh check
```

It tries everything and says one line for each: `good`, `look` (works, but read it) or `fix`. Repeat until there is no `fix`. The first
time it builds an image, which takes some minutes.

```
sh scripts/server.sh start
```

It builds the rest, prepares the database and starts. Building needs the internet, also `huggingface.co`. The certificate for the site comes by
itself.

Make your own account for the super admin panel. The password and the key for an authenticator app are shown once:

```
sh scripts/server.sh exec api \
  node backend/dist/scripts/create-operator.js --email you@your-domain.com --name "Your name"
```

Now put the secrets in order:

1. Save a copy of `infra/production.env` in the password manager. **Without `TOKEN_ENCRYPTION_KEY` every mailbox has to be connected again and
   every sign-in code set up again.** Never keep it in the same place as the backups: together they open everything.
2. Then empty `ADMIN_DATABASE_URL`, `CD_APP_PASSWORD`, `CD_MIGRATOR_PASSWORD` and `CD_BACKUP_PASSWORD` in the file on the server. They are only
   for the first start.

## 3. Buyers' mail

1. Show the secret: `grep INBOUND_MAIL_WEBHOOK_SECRET infra/production.env`
2. In Postmark, set the webhook of the inbound stream to
   `https://inbound:<the secret>@<your site>/v1/webhooks/inbound-mail/postmark`
3. Tick "Include raw email content in JSON payload". Without it nothing is accepted.

## 4. See that it works

1. `sh scripts/server.sh check` once more. Now it also says that the site and the worker answer.
2. Open `https://<your site>/super-admin` and sign in. **System** shows every part as working.
3. Add a workspace for yourself as in section 6, open its setup, and send an email with two items to its intake address. A draft quote
   appears within a few minutes.
4. Point an uptime check at `https://<your site>/v1/health` and `https://<your site>/v1/health/worker`. Counterdesk emails you when a part
   stops, but it cannot do that when the whole server is down.

## 5. Backups, before the first customer

- Point-in-time recovery at the database provider is on, for seven days or more.
- Every night, on the second machine: `BACKUP_DATABASE_URL=… sh scripts/backup-db.sh /backups`. The address is the one in
  `DATABASE_URL`, with `cd_backup` and its password from your copy. It keeps 14 days (`KEEP_DAYS`). Have the machine tell you when it fails.
- **Try a restore now, and again every three months.** A backup that was never restored is a hope. Into an empty database:
  `RESTORE_DATABASE_URL=… sh scripts/restore-db.sh /backups/<file>`, with the provider's admin login. It prints the number of workspaces,
  requests and quotes. On another database server, run `scripts/create-db-roles.mjs` first.
- Versioning of the file storage is on. `check` says so.

What to do when something is lost is in [running.md](running.md#when-something-is-lost).

## 6. The first customer

Use **Add a customer** in the super admin panel. The same can be done on the server:

```
sh scripts/server.sh exec api \
  node backend/dist/scripts/create-workspace.js --name "Bolt Barn" --admin-name "Lee" \
  --admin-email lee@boltbarn.example --buyer-address quotes@boltbarn.example --timezone America/Chicago --plan pilot
```

It prints the intake address. The admin gets an invitation by email that works for seven days, or the command prints the link when no mail account
is set. From there the app leads them through **Setup** in three steps: add your items, try a real request, get your emails in. The address, the
team, customers and approval rules can follow later. If a step is still open on the second and on the seventh day, the admins get an email about it.

A workspace reads any products. If the list is mostly fasteners, pipe or electrical supplies, the **Items** page offers the extra rules for it.

**Buyer mail.** The customer keeps their mailbox and has a copy sent to the intake address. Setup has text to pass on to whoever
looks after their email:

- Microsoft 365: a mail flow rule that adds the intake address as a Bcc recipient. New rules start switched off.
- Google Workspace: a Routing rule that adds the intake address as another recipient.

An ordinary forward replaces the sender, and then every request seems to come from the customer. Neither rule has been tried on a
real Microsoft or Google account yet. Do it together with the first customer, with the list in
[pilot-runbooks.md](pilot-runbooks.md), section 14. Setup marks the step done when the first email has arrived.

Mail to an intake address that no customer has is kept for 30 days. The panel lists the address under "Needs you", and the
people who can open the panel get an email, at most once a day.

## 7. Before you send anybody to the public site

- Fill in `COMPANY_NAME`, `COMPANY_ADDRESS` and `COMPANY_EMAIL`. The footer and the privacy page show them.
- Let a lawyer read the privacy and the security page. There are no terms of service, no data processing agreement and no support promise
  yet. A business will ask for them before it signs.
- Read `/pricing` once more: those prices are a promise from the day the site is open.
- Send a pilot request from the home page and answer it. They are kept in the super admin panel for a year at most, and also go to
  `PILOT_REQUESTS_TO`, a mailbox somebody should read every day. While there is no such mailbox and nobody can open the panel, the page says
  that pilots are not open.

After changing one of these values, run `sh scripts/server.sh start` again: the company and the site address are built into the pages.

## When your set-up is different

### Encryption

The database holds costs and margins, so its connection has to be encrypted unless it is on the same private network. `init` sees to that
for a provider with a public certificate. Use `rediss://` for Redis. When the connection is not encrypted, the log says so at every start.

- Some providers sign with their own certificate. Save it as `infra/certs/ca.pem` **before** `init`, which then uses it. The nightly backup takes
  `?sslmode=verify-full&sslrootcert=/path/to/ca.pem`.
- By hand: `DATABASE_URL` and `ADMIN_DATABASE_URL` end with `?sslmode=verify-full`, `DATABASE_MIGRATE_URL` with
  `?sslmode=require&sslaccept=strict`, and with your own certificate also `&sslcert=/certs/ca.pem`, next to
  `NODE_EXTRA_CA_CERTS=/certs/ca.pem`.
- In an address, write special characters of a password the way web addresses do: `$` is `%24`, `#` is `%23`, `@` is `%40`, `/` is `%2F`. In other
  values that you type into the file, `$`, `#` and spaces need single quotes around the value, or Docker cuts it off.

### Another proxy in front

Answer `:80` for the web address, then set `TRUST_PROXY_HOPS=2` and `TRUSTED_PROXIES` to the address range of that proxy (such as
`10.0.0.0/8`). Without the last one every visitor counts as one, and they share one limit.

### Mail that comes in another way

Another provider can post the raw message to `/v1/webhooks/inbound-mail`, signed with the same secret.
