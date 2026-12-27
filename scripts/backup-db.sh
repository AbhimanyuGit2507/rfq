#!/bin/sh
# Writes one backup of the database and deletes backups older than KEEP_DAYS.
#   BACKUP_DATABASE_URL=postgresql://cd_backup:...@host:5432/db sh scripts/backup-db.sh /backups
# cd_backup reads every workspace and changes nothing. scripts/create-db-roles.mjs gives it a password.
set -eu
dir="${1:?Give the folder for the backups}"
url="${BACKUP_DATABASE_URL:?}"
keep="${KEEP_DAYS:-14}"
umask 077

# Row security would leave rows out without a word, so ask first whether this login sees all of them.
missing=$(psql "$url" -v ON_ERROR_STOP=1 -Atc "
  select case
    when (select rolsuper or rolbypassrls from pg_roles where rolname = current_user) then ''
    when not pg_has_role(current_user, 'cd_backup', 'usage') then 'everything: sign in as cd_backup'
    else coalesce((select string_agg(c.relname, ', ') from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relrowsecurity and n.nspname in ('public', 'platform') and not exists (
        select 1 from pg_policy p where p.polrelid = c.oid and p.polcmd in ('r', '*')
          and (select oid from pg_roles where rolname = 'cd_backup') = any(p.polroles))), '')
  end")
if [ -n "$missing" ]; then
  echo "This login cannot read all of it ($missing). Nothing was saved." >&2
  exit 1
fi

mkdir -p "$dir"
file="$dir/counterdesk-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump --format=custom --no-password --enable-row-security --dbname="$url" --file="$file.part"
pg_restore --list "$file.part" >/dev/null
mv "$file.part" "$file"
find "$dir" -name 'counterdesk-*.dump' -mtime "+$keep" -delete
echo "Saved $file"
