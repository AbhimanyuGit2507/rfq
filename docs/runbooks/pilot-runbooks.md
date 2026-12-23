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
- Quarterly restore to staging with row-count and checksum verification.

