#!/bin/sh
# Starts Counterdesk the way going-live.md says, with made-up secrets, and tries what has to work on a real server:
# start, start again, a failing migration, going back. For the automatic checks and for trying out a server.
set -eu
cd "$(dirname "$0")/.."
[ ! -e infra/production.env ] || { echo "infra/production.env exists. This check writes its own and does not touch yours." >&2; exit 1; }

export COMPOSE_EXTRA=${COMPOSE_EXTRA:-infra/docker-compose.check.yml}
export COMPOSE_PROJECT_NAME=counterdesk-check
PORT=${CHECK_PORT:-8090}
secret() { openssl rand -hex 32; }
APP=$(openssl rand -hex 12) MIGRATOR=$(openssl rand -hex 12)
set_value() { sed -i "s|^$1=.*|$1=$2|" infra/production.env; }

cp infra/production.env.example infra/production.env
clean_up() {
  code=$?
  [ $code -eq 0 ] || sh scripts/server.sh logs --tail 40 release api worker sidecar || true
  sh scripts/server.sh down --volumes --remove-orphans > /dev/null 2>&1 || true
  rm -f infra/production.env infra/.version
  exit $code
}
trap clean_up EXIT

set_value SITE_ADDRESS :80
for name in WEB_BASE_URL APP_BASE_URL CORS_ORIGINS; do set_value $name "http://localhost:$PORT"; done
set_value DATABASE_URL "postgresql://cd_app:$APP@db:5432/counterdesk"
set_value DATABASE_MIGRATE_URL "postgresql://cd_migrator:$MIGRATOR@db:5432/counterdesk"
set_value ADMIN_DATABASE_URL postgresql://postgres:check@db:5432/counterdesk
set_value CD_APP_PASSWORD "$APP"
set_value CD_MIGRATOR_PASSWORD "$MIGRATOR"
set_value CD_BACKUP_PASSWORD "$(openssl rand -hex 12)"
set_value REDIS_URL redis://redis:6379
set_value S3_ENDPOINT http://storage:9000
set_value STORAGE_ORIGIN http://storage:9000
set_value S3_BUCKET counterdesk
set_value S3_ACCESS_KEY check-storage
set_value S3_SECRET_KEY check-storage-secret
for name in TOKEN_ENCRYPTION_KEY SESSION_SECRET INTERNAL_API_KEY INBOUND_MAIL_WEBHOOK_SECRET; do set_value $name "$(secret)"; done
set_value INTAKE_DOMAIN in.check.example
# Never called: nothing is read here.
set_value LLM_PRIMARY_PROVIDER openai
set_value LLM_PRIMARY_API_KEY not-a-real-key
printf 'HTTP_PORT=%s\nHTTPS_PORT=%s\n' "$PORT" "$((PORT + 1))" >> infra/production.env

answers() {
  for path in /v1/health /v1/health/worker /security; do
    curl -sf --retry 15 --retry-delay 1 --retry-all-errors -o /dev/null "http://localhost:$PORT$path" || { echo "$path does not answer" >&2; exit 1; }
  done
}

echo '--- the first start'
VERSION=check sh scripts/server.sh up -d --wait db redis storage
VERSION=check sh scripts/server.sh start
answers
sh scripts/server.sh exec -T api node backend/dist/scripts/create-operator.js --email check@example.com --name Check > /dev/null

echo '--- a version whose migration fails leaves the running one alone'
printf 'FROM counterdesk-backend:check\nUSER root\nRUN mkdir prisma/migrations/9999_broken && echo "CREATE TABLE public.half_done (id int); SELECT not_there;" > prisma/migrations/9999_broken/migration.sql\nUSER node\n' \
  | docker build -q -t counterdesk-backend:check-broken - > /dev/null
if VERSION=check-broken sh scripts/server.sh run --rm --no-deps release; then echo 'A broken migration went through' >&2; exit 1; fi
answers

echo '--- going back needs no migration'
sh scripts/server.sh back check
answers

echo '--- after the failed one is marked as undone, the next start works, also with containers that run already'
sh scripts/server.sh run --rm --no-deps release node node_modules/prisma/build/index.js migrate resolve --rolled-back 9999_broken
VERSION=check sh scripts/server.sh start
answers
docker image rm counterdesk-backend:check-broken > /dev/null
echo 'Production starts, survives a failed migration and goes back.'
