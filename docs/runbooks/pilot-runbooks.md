# Pilot Operational Runbooks (§28.2)

## 1. Requests That Are Stuck or Failed
- Every ten minutes the worker looks for requests and mail that no job is left for, and queues them again. After three tries in a day
  a request is shown as failed.
- System in the super admin panel shows how many requests wait and how many failed. The page of a customer lists its failed requests with
  the step each failed at. "Read them again" there runs them again and looks for lost mail at once, also for mail whose first step failed.
- Mail of a paused customer is kept and read when the pause ends.
- A rep can run one again on its page. What the AI had already read is reused, so a retry of a long document is not paid twice.
- One request in detail: `stage_runs` and `llm_calls` for its `rfq_id`, then `POST /v1/admin/rfqs/:id/replay { "fromStage": "..." }`.

## 2. Model Provider Outage
- Verify `llm` fallback provider triggers in `llm_calls` (`outcome = 'fallback'`).
- Without an answer a request is tried again for about 85 minutes, then shown as failed. When the provider refuses the key or the account has
  no credit, everybody with the panel gets an email. Afterwards use "Read them again" on each customer's page.

## 3. Inbound Mail Silence
- Check `mailboxes.last_message_at` and `mailboxes.status` (`needs_redirect_fix`).
- Confirm customer's mailbox rule is a **Redirect** (preserving `From` and `Message-ID`), not a Forward, and check Microsoft 365 outbound auto-forward policy.

## 4. Bad Release Rollback
- `sh scripts/server.sh back <version>`, see [running.md](running.md#going-back). Migrations stay applied: they may only add, and what
  they make unnecessary is removed by a later version.

## 5. Backup & Restore Drill
- PostgreSQL managed PITR (≥ 7-day window, RPO ≤ 15 min, RTO ≤ 4 h) + daily `scripts/backup-db.sh` as `cd_backup`.
- A new table with row security needs the policy `backup_reads` in its migration (see `0032`). Without it the backup refuses to run.
- Quarterly restore with `scripts/restore-db.sh`. The steps are in [going-live.md](going-live.md#5-backups-before-the-first-customer).


## 6. Database Passwords
- Migration `0002` creates the roles with passwords that are public. Before the first production migration run
  `scripts/create-db-roles.mjs` with an admin connection and three passwords of your own. The migration then leaves the roles alone.
- To change passwords later, run it again, then update `DATABASE_URL` and `DATABASE_MIGRATE_URL` and restart.
- With `NODE_ENV=production` the backend does not start while a role still accepts a public password.

## 7. Someone Cannot Sign In
- An admin opens Team, New password link, and passes the link on. It works once, for 3 days, and replaces older links.
- Setting a password ends that person's open sessions.
- When the only admin is locked out: super admin panel, the customer's page, People, "Send a sign-in link". It goes to that person by email.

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
- The admins of the workspace get a notice when the ERP refuses the key, and when it was out of reach for three days. Settings names the reason.
- To end a connection, use Disconnect in Settings. The key is deleted, and items, customers and prices stay.

## 11. Switching On Sending From a Rep's Mailbox
- Register a web application with Google Cloud (permission `gmail.send`) and/or Microsoft Entra (`Mail.Send`, delegated).
- The redirect address is `<WEB_BASE_URL>/connect-email`.
- Set `GOOGLE_OAUTH_CLIENT_ID` and `_SECRET`, or the `MICROSOFT_` pair, and restart. Each rep then connects under "Your email".
- "The email was not sent": `sent_emails.error` has the provider's answer. "Connect again" means the provider ended the
  connection, for example after a password change.

## 12. Switching On Sign-in With Google or Microsoft
- Same client as in section 11. Add a second redirect address: `<WEB_BASE_URL>/sign-in/callback`. The buttons appear by themselves after a restart.
- Google: the scopes are `openid`, `email` and `profile`. If the consent screen is in testing, only listed test users get in.
- Microsoft Entra: accounts in any organizational directory and personal accounts. Under Token configuration add the optional claims `email` and `xms_edov` to the
  ID token. Without `xms_edov`, everybody signs in with the password once and connects the account under Your account.
- "Not connected to anyone here yet": the provider does not answer for the address. Sign in with the password, then connect it.
- Somebody left the company: block them under Team. Closing their Google or Microsoft account alone does not end an open session here.

## 13. The First Real QuickBooks Company File
Nothing here has been tried with a real QuickBooks yet, only with a stand-in that keeps to Conductor's published rules. Do it with a sample file first.

1. **A Windows computer that stays on**, with QuickBooks Desktop. Conductor describes a rented Windows server and Intuit's 30-day trial, which has
   a sample company with items and customers in it: <https://docs.conductor.is/qbd/test-instance.md>. Do not register the trial, it can lock you out.
2. **Connect** the file in the Conductor dashboard, with the Web Connector on that computer: <https://docs.conductor.is/quickstart.md>.
3. **In the app**, as an admin: Settings, ERP. Enter the secret key and the end-user ID. Items, customers and prices arrive by themselves.
4. **Turn on exception reports** under Exceptions. Two years of invoices take a while. QuickBooks answers one question at a time.
5. **Run the connection check** under Settings, ERP. Compare the counts with the Item List and the Customer Center (active only), and the monthly totals with a Custom
   Transaction Detail report, filtered by transaction type Invoice and then Bill, totaled by month. Write down every month that differs, and one document in it.
6. **Write one estimate:** a request with two items for a test customer, approve, write to the ERP. Compare quantity, unit, price and total in QuickBooks, then delete the estimate there.
7. **Look at ten exceptions** of different reports together with somebody who knows the company. For each wrong one note the document numbers.
8. Send the connection check (Download CSV) with the notes. It has no names in it. The notes may.

## 14. Buyer Mail: the First Customer's Rule
Nobody has tried this on a real Microsoft 365 or Google Workspace account yet. Do it on a call with whoever runs the customer's
email, half an hour, and write down what differs from this list.

Before the call: the intake address from the panel, and an outside mailbox to send from that is not at the customer's domain.

1. Microsoft 365: Exchange admin center, Mail flow, Rules, add a rule. Condition: the recipient is the quotes address. Action: add
   the intake address to the Bcc box. Switch the rule on, because new rules start switched off.
   Google Workspace: Admin console, Apps, Google Workspace, Gmail, Routing. Inbound mail for the quotes address, also deliver to
   the intake address.
2. Send from the outside mailbox: a plain request, one with a PDF, and one with a spreadsheet.
3. Check for each: it is under Requests within a few minutes, the sender is the outside address and not the customer's, the file is
   there, and the customer still has the email in their own mailbox.
4. Answer one of them from the outside mailbox and check that it lands with the same request.
5. Wrong sender: an ordinary forward is in use instead of the rule. Nothing arrives: look under "Needs you" in the super admin panel
   for a mistyped address, then in the message trace (Microsoft) or the email log search (Google), which show whether it was sent.
   Some companies block mail that goes on to outside addresses by itself, and their admin has to allow the intake domain.
