#!/bin/sh
# Runs once before a new version starts: roles (first time, or to change passwords), migrations, storage.
set -eu
cd "$(dirname "$0")/.."

if [ -n "${ADMIN_DATABASE_URL:-}" ]; then
  node scripts/create-db-roles.mjs
fi
node node_modules/prisma/build/index.js migrate deploy
node scripts/ensure-bucket.mjs
