# ADR-029: Export covers every table by default; deletion waits a week

**Status:** accepted.

## Decision

**Export.** A background job writes every table that has a `tenant_id` as CSV, with exact values, plus the original
files. A table is left out only when it is named in `NOT_EXPORTED` with a reason. Keys, codes and hashes are never
included. The file is kept for 24 hours.

**Deletion.** An admin types the workspace name and their password. For 7 days everyone sees a notice and any admin can
stop it. Then the workspace is closed, and at least an hour later its files and rows are removed. A row without a name
stays in `platform.tenants` as proof of the deletion. The database itself refuses to delete rows that are not due.

## Consequences

A table added later is exported and deleted without extra work. Backups still hold the data until they expire; see
runbook section 8.
