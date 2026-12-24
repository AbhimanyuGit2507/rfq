# Pilot Operational Runbooks (§28.2)

## 1. Stuck Queue / DLQ Recovery
- Check `GET /v1/admin/health` and `GET /v1/admin/failed-jobs`.
- Inspect `stage_runs` and `llm_calls` for the failed `rfq_id`.
- Fix root cause (e.g., transient sidecar/provider timeout), then trigger `POST /v1/admin/rfqs/:id/replay { "fromStage": "..." }`.

## 2. Model Provider Outage
- Verify `llm` fallback provider triggers in `llm_calls` (`outcome = 'fallback'`).
- If both providers fail, pause `catalog.enrich` and inspect `LLM_PRIMARY_*` / `LLM_FALLBACK_*` status.

## 3. Inbound Mail Silence
- Check `mailboxes.last_message_at` and `mailboxes.status` (`needs_redirect_fix`).
- Confirm customer's mailbox rule is a **Redirect** (preserving `From` and `Message-ID`), not a Forward, and check Microsoft 365 outbound auto-forward policy.

## 4. Bad Release Rollback
- Roll back container image to the previous tag; database migrations are expand-then-contract backward-compatible (`prisma migrate deploy` stays applied).

## 5. Backup & Restore Drill
- PostgreSQL managed PITR (≥ 7-day window, RPO ≤ 15 min, RTO ≤ 4 h) + daily logical `pg_dump` backups.
- Quarterly restore with `scripts/restore-db.sh`. The steps are in [going-live.md](going-live.md), section 5.


## 6. Database Passwords
- Migration `0002` creates the roles with passwords that are public. Before the first production migration run
  `scripts/create-db-roles.mjs` with an admin connection and two passwords of your own. The migration then leaves the roles alone.
- To change passwords later, run it again, then update `DATABASE_URL` and `DATABASE_MIGRATE_URL` and restart.
- With `NODE_ENV=production` the backend does not start while a role still accepts a public password.

## 7. Someone Cannot Sign In
- An admin opens Settings, People, New password link, and passes the link on. It works once, for 3 days, and replaces older links.
- Setting a password ends that person's open sessions.
- When the only admin is locked out there is no ready-made command: call `AuthService.issuePasswordLink` from a one-off script with the production settings.

## 8. Export and Deletion of a Workspace
- Admins do both in Settings. The hourly `maintenance` queue removes old exports and carries out deletions.
- A deletion that fails is logged as `Maintenance failed: workspace deletion` and tried again every hour. Files go first, then rows.
- Backups keep the data until they expire. After restoring one, compare it with `platform.tenants.deleted_at` from before
  the restore and delete those workspaces again. Tell customers the backup period when they ask for deletion.
- The same goes for what was learned from one customer: before the restore, list the `customer.memory_wiped`,
  `customer.memory_removed` and `customer.memory_off` rows of `audit_events`, and do them again on the customer page after it.
- Object storage: versions are removed too. Object lock, if switched on, prevents deletion.

## 9. Error Tracking
- Set `ERROR_TRACKING_DSN` to the DSN of a Sentry-compatible project. Empty means errors are only in the log.
- Server errors, failed jobs, failed housekeeping and pages that break in the browser are reported with the place and the tenant id,
  never with message text, prices or customer names.

## 10. QuickBooks Data Is Old
- Settings shows when items, customers and prices were last read. `sync_runs` has the reason of a failed run.
- The computer with the company file has to be on. The next check is within 15 minutes of it coming back.

## 11. Switching On Sending From a Rep's Mailbox
- Register a web application with Google Cloud (permission `gmail.send`) and/or Microsoft Entra (`Mail.Send`, delegated).
- The redirect address is `<WEB_BASE_URL>/connect-email`.
- Set `GOOGLE_OAUTH_CLIENT_ID` and `_SECRET`, or the `MICROSOFT_` pair, and restart. Each rep then connects under "Your email".
- "The email was not sent": `sent_emails.error` has the provider's answer. "Connect again" means the provider ended the
  connection, for example after a password change.
