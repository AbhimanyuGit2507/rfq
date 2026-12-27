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
# The tables go to the roles that own them. An admin who is not a superuser has to belong to those roles first.
psql "$url" -q -v ON_ERROR_STOP=1 <<'SQL'
select format('grant cd_migrator, cd_platform_owner, cd_backup to %I', current_user)
where not (select rolsuper from pg_roles where rolname = current_user) \gexec
select format('grant create on database %I to cd_migrator', current_database()) \gexec
grant usage, create on schema public to cd_migrator;
SQL
# Without comments: those on extensions belong to the database provider.
pg_restore --exit-on-error --no-comments --no-password --dbname="$url" "$file"
psql "$url" -v ON_ERROR_STOP=1 <<'SQL'
set row_security = on;
set role cd_backup;
select (select count(*) from platform.tenants) as workspaces, (select count(*) from rfqs) as requests,
  (select count(*) from quotations) as quotes, (select max(at) from audit_events) as last_event;
SQL
