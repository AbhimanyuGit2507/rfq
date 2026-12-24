#!/bin/sh
# Restores a backup into an EMPTY database and prints what came back.
#   RESTORE_DATABASE_URL=postgresql://admin:...@host:5432/empty_db sh scripts/restore-db.sh file.dump
# Create the roles in that server first (scripts/create-db-roles.mjs), because the backup refers to them.
set -eu
file="${1:?Give the backup file}"
url="${RESTORE_DATABASE_URL:?}"
if [ "$(psql "$url" -Atc "select count(*) from pg_tables where schemaname in ('public', 'platform')")" != 0 ]; then
  echo "That database is not empty. Nothing was changed." >&2
  exit 1
fi
pg_restore --exit-on-error --no-password --dbname="$url" "$file"
psql "$url" -c "select (select count(*) from platform.tenants) as workspaces, (select count(*) from rfqs) as requests,
  (select count(*) from quotations) as quotes, (select max(at) from audit_events) as last_event"
