#!/bin/sh
# Starts Counterdesk the way going-live.md says, with made-up values, and tries what has to work on a real server:
# the settings, the check, start, start again, a failing migration, going back. For the automatic checks and for trying out a server.
set -eu
cd "$(dirname "$0")/.."
[ ! -e infra/production.env ] || { echo "infra/production.env exists. This check writes its own and does not touch yours." >&2; exit 1; }

export COMPOSE_EXTRA=${COMPOSE_EXTRA:-infra/docker-compose.check.yml}
export COMPOSE_PROJECT_NAME=counterdesk-check
export VERSION=${VERSION:-check}
PORT=${CHECK_PORT:-8090}

clean_up() {
  code=$?
  [ $code -eq 0 ] || sh scripts/server.sh logs --tail 40 release api worker sidecar || true
  sh scripts/server.sh down --volumes --remove-orphans > /dev/null 2>&1 || true
  rm -f infra/production.env infra/.version
  exit $code
}
trap clean_up EXIT

echo '--- the settings'
settings() {
  # The AI provider is never called: nothing is read here, and infra/docker-compose.check.yml keeps its address out of reach.
  SITE_ADDRESS=:80 WEB_BASE_URL="http://localhost:$PORT" \
    ADMIN_DATABASE_URL=postgresql://postgres:check@db:5432/counterdesk REDIS_URL=redis://redis:6379 \
    S3_ENDPOINT=http://storage:9000 S3_BUCKET=counterdesk S3_ACCESS_KEY=check-storage S3_SECRET_KEY=check-storage-secret \
    INTAKE_DOMAIN=in.check.example LLM_PRIMARY_PROVIDER=openai LLM_PRIMARY_API_KEY=not-a-real-key \
    COMPANY_NAME="Check & O'Brien #1" sh scripts/server.sh init < /dev/null
}
said=$(settings)
printf 'HTTP_PORT=%s\nHTTPS_PORT=%s\n' "$PORT" "$((PORT + 1))" >> infra/production.env
before=$(cksum < infra/production.env)
settings > /dev/null
[ "$(cksum < infra/production.env)" = "$before" ] || { echo 'A second init changed what was there' >&2; exit 1; }
[ "$(stat -c %a infra/production.env)" = 600 ] || { echo 'Others can read infra/production.env' >&2; exit 1; }
for value in $(sed -nE 's/^(CD_.*_PASSWORD|S3_SECRET_KEY|LLM_PRIMARY_API_KEY|TOKEN_ENCRYPTION_KEY|SESSION_SECRET|INTERNAL_API_KEY|INBOUND_.*SECRET)=//p' infra/production.env); do
  case $said in *"$value"*) echo 'init printed a secret' >&2; exit 1 ;; esac
done

# Everything but the AI provider has to be fine, and how full this disk is does not matter here.
expect_checked() {
  lines=$(sh scripts/server.sh check) || true
  echo "$lines"
  for line in "$@"; do echo "$lines" | grep -qF "$line" || { echo "The check does not say: $line" >&2; exit 1; }; done
  if echo "$lines" | grep '^fix' | grep -vE 'AI: openai|Disk:'; then echo 'The check finds fault with a good server' >&2; exit 1; fi
}

answers() {
  for path in /v1/health /v1/health/worker /security; do
    curl -sf --retry 15 --retry-delay 1 --retry-all-errors -o /dev/null "http://localhost:$PORT$path" || { echo "$path does not answer" >&2; exit 1; }
  done
}

echo '--- the first start'
sh scripts/server.sh up -d --wait db redis storage
expect_checked 'cd_app gets its password at the next start' 'pgvector is there' 'no bucket counterdesk yet' 'fix   AI: openai'
sh scripts/server.sh start
answers
expect_checked 'cd_app can sign in' 'cd_migrator can sign in' 'cd_backup can sign in' 'Redis: answers' 'reading and deleting work' '/v1/health/worker answers'
sh scripts/server.sh exec -T api node backend/dist/scripts/create-operator.js --email check@example.com --name Check > /dev/null

echo '--- a version whose migration fails leaves the running one alone'
printf 'FROM counterdesk-backend:%s\nUSER root\nRUN mkdir prisma/migrations/9999_broken && echo "CREATE TABLE public.half_done (id int); SELECT not_there;" > prisma/migrations/9999_broken/migration.sql\nUSER node\n' "$VERSION" \
  | docker build -q -t "counterdesk-backend:$VERSION-broken" - > /dev/null
if VERSION="$VERSION-broken" sh scripts/server.sh run --rm --no-deps release; then echo 'A broken migration went through' >&2; exit 1; fi
answers

echo '--- going back needs no migration'
sh scripts/server.sh back "$VERSION"
answers

echo '--- after the failed one is marked as undone, the next start works, also with containers that run already'
sh scripts/server.sh run --rm --no-deps release node node_modules/prisma/build/index.js migrate resolve --rolled-back 9999_broken
sh scripts/server.sh start
answers
docker image rm "counterdesk-backend:$VERSION-broken" > /dev/null
echo 'Production starts, survives a failed migration and goes back.'
