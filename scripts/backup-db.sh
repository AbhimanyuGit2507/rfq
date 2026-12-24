#!/bin/sh
# Writes one backup of the database and deletes backups older than KEEP_DAYS.
#   ADMIN_DATABASE_URL=postgresql://admin:...@host:5432/db sh scripts/backup-db.sh /backups
# Needs an admin account: the app's own accounts can only read one workspace at a time.
set -eu
dir="${1:?Give the folder for the backups}"
keep="${KEEP_DAYS:-14}"
umask 077
mkdir -p "$dir"
file="$dir/counterdesk-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump --format=custom --no-password --dbname="${ADMIN_DATABASE_URL:?}" --file="$file.part"
pg_restore --list "$file.part" >/dev/null
mv "$file.part" "$file"
find "$dir" -name 'counterdesk-*.dump' -mtime "+$keep" -delete
echo "Saved $file"
