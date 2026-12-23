#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

RUN_TS="$(date +%Y%m%d-%H%M%S)"
RUN_DIR="$ROOT_DIR/logs/runs/$RUN_TS"
PID_DIR="$ROOT_DIR/logs/pids"
mkdir -p "$RUN_DIR" "$PID_DIR"

ln -sfn "$RUN_DIR/startup.log" "$ROOT_DIR/logs/startup.log"
ln -sfn "$RUN_DIR/infra.log" "$ROOT_DIR/logs/infra.log"
ln -sfn "$RUN_DIR/sidecar.log" "$ROOT_DIR/logs/sidecar.log"
ln -sfn "$RUN_DIR/backend.log" "$ROOT_DIR/logs/backend.log"
ln -sfn "$RUN_DIR/frontend.log" "$ROOT_DIR/logs/frontend.log"

touch "$RUN_DIR/startup.log" "$RUN_DIR/infra.log" "$RUN_DIR/sidecar.log" "$RUN_DIR/backend.log" "$RUN_DIR/frontend.log"
exec > >(tee -a "$RUN_DIR/startup.log") 2>&1

echo "[counterdesk] Starting local stack (logs -> $RUN_DIR)"

if [ ! -f "$ROOT_DIR/.env" ]; then
  echo "[counterdesk] Creating .env from .env.example"
  cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
fi

set -a
# shellcheck disable=SC1091
. "$ROOT_DIR/.env"
set +a

bash "$ROOT_DIR/scripts/stop-local.sh" --keep-docker

port_in_use() {
  node -e "
    import('node:net').then(({ createServer }) => {
      const s = createServer();
      s.once('error', () => process.exit(0));
      s.once('listening', () => s.close(() => process.exit(1)));
      s.listen($1, '0.0.0.0');
    });
  " >/dev/null 2>&1
}

container_host_port() {
  local cname="$1"
  local internal="$2"
  docker port "$cname" "$internal" 2>/dev/null | head -n 1 | awk -F: '{print $NF}' || true
}

pick_port() {
  local preferred="$1"
  local fallback="$2"
  local cname="$3"
  local internal="$4"

  local existing
  existing="$(container_host_port "$cname" "$internal")"
  if [ -n "$existing" ]; then
    echo "$existing"
    return
  fi

  local p="$preferred"
  if port_in_use "$p"; then
    p="$fallback"
    while port_in_use "$p"; do
      p=$((p + 1))
    done
  fi
  echo "$p"
}

export PG_PORT="$(pick_port 5432 5442 cd-postgres 5432/tcp)"
export REDIS_PORT="$(pick_port 6379 6389 cd-redis 6379/tcp)"
export S3_PORT="$(pick_port 9000 9100 cd-s3 9000/tcp)"
export S3_CONSOLE_PORT="$(pick_port 9001 9101 cd-s3 9001/tcp)"
export SMTP_PORT="$(pick_port 1025 1125 cd-mailpit 1025/tcp)"
export MAILPIT_PORT="$(pick_port 8025 8125 cd-mailpit 8025/tcp)"
export SIDECAR_PORT="$(pick_port 8001 8101 cd-sidecar 8001/tcp)"
export PORT="${PORT:-3001}"
if port_in_use "$PORT"; then
  PORT="$(pick_port 3001 3101 cd-none 0)"
fi
export FRONTEND_PORT="$(pick_port 5173 5273 cd-none 0)"

export DATABASE_URL="postgresql://cd_app:cd_app_dev_password@localhost:${PG_PORT}/cd_db?schema=public"
export DATABASE_MIGRATE_URL="postgresql://postgres:postgres_dev_password@localhost:${PG_PORT}/cd_db?schema=public"
export REDIS_URL="redis://localhost:${REDIS_PORT}"
export S3_ENDPOINT="http://localhost:${S3_PORT}"
export SIDECAR_URL="http://localhost:${SIDECAR_PORT}"
export APP_BASE_URL="http://localhost:${PORT}"
export WEB_BASE_URL="http://localhost:${FRONTEND_PORT}"
export CORS_ORIGINS="http://localhost:${FRONTEND_PORT},http://127.0.0.1:${FRONTEND_PORT}"

echo "[counterdesk] Resolved ports: PG=$PG_PORT REDIS=$REDIS_PORT S3=$S3_PORT/$S3_CONSOLE_PORT MAILPIT=$SMTP_PORT/$MAILPIT_PORT SIDECAR=$SIDECAR_PORT API=$PORT WEB=$FRONTEND_PORT"

echo "[counterdesk] Generating Prisma client and building workspace packages & backend..."
npx prisma generate --schema "$ROOT_DIR/prisma/schema.prisma"
npm run build --workspace=@cd/contracts --workspace=@cd/pricing --workspace=@cd/vertical-packs --workspace=@cd/connectors --workspace=@cd/backend

echo "[counterdesk] Starting Docker infrastructure (postgres, redis, s3, mailpit, sidecar)..."
docker compose -f "$ROOT_DIR/infra/docker-compose.yml" up -d --build

docker compose -f "$ROOT_DIR/infra/docker-compose.yml" logs -f --tail=50 postgres redis s3 mailpit </dev/null > "$RUN_DIR/infra.log" 2>&1 &
echo $! > "$PID_DIR/infra-logs.pid"

docker compose -f "$ROOT_DIR/infra/docker-compose.yml" logs -f --tail=50 sidecar </dev/null > "$RUN_DIR/sidecar.log" 2>&1 &
echo $! > "$PID_DIR/sidecar-logs.pid"

echo "[counterdesk] Waiting for Postgres, Redis, S3, and Sidecar..."
for i in $(seq 1 45); do
  if docker exec cd-postgres pg_isready -U postgres -d cd_db >/dev/null 2>&1 \
    && docker exec cd-redis redis-cli ping >/dev/null 2>&1 \
    && curl -sf "http://127.0.0.1:${SIDECAR_PORT}/healthz" >/dev/null 2>&1 \
    && curl -s -o /dev/null "http://127.0.0.1:${S3_PORT}/"; then
    break
  fi
  if [ "$i" -eq 45 ]; then
    echo "[counterdesk] ERROR: Infrastructure failed to become ready in time." >&2
    exit 1
  fi
  sleep 2
done

echo "[counterdesk] Ensuring S3 bucket '${S3_BUCKET}' exists..."
node --input-type=module -e "
  import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
  const s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY, secretAccessKey: process.env.S3_SECRET_KEY },
  });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET }));
  }
"

echo "[counterdesk] Running database migrations and demo seed..."
npx prisma migrate deploy --schema "$ROOT_DIR/prisma/schema.prisma"
npx tsx "$ROOT_DIR/backend/src/scripts/seed.ts"

echo "[counterdesk] Starting Backend API + Workers on http://localhost:${PORT}..."
setsid node "$ROOT_DIR/backend/dist/main.js" </dev/null > "$RUN_DIR/backend.log" 2>&1 &
BACKEND_PID=$!
echo "$BACKEND_PID" > "$PID_DIR/backend.pid"

for i in $(seq 1 45); do
  if curl -sf "http://127.0.0.1:${PORT}/v1/health" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
    echo "[counterdesk] ERROR: Backend exited unexpectedly. Check $RUN_DIR/backend.log" >&2
    tail -n 40 "$RUN_DIR/backend.log" >&2
    exit 1
  fi
  sleep 2
done

echo "[counterdesk] Starting Frontend dev server on http://localhost:${FRONTEND_PORT}..."
(
  cd "$ROOT_DIR/frontend"
  setsid "$ROOT_DIR/node_modules/.bin/vite" --host localhost --port "${FRONTEND_PORT}" </dev/null > "$RUN_DIR/frontend.log" 2>&1 &
  echo $! > "$PID_DIR/frontend.pid"
)
FRONTEND_PID="$(cat "$PID_DIR/frontend.pid")"

for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${FRONTEND_PORT}/" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$FRONTEND_PID" >/dev/null 2>&1; then
    echo "[counterdesk] ERROR: Frontend exited unexpectedly. Check $RUN_DIR/frontend.log" >&2
    tail -n 40 "$RUN_DIR/frontend.log" >&2
    exit 1
  fi
  sleep 1
done

echo ""
echo "Counterdesk local environment is UP:"
echo "  Frontend UI : http://localhost:${FRONTEND_PORT}"
echo "  Backend API : http://localhost:${PORT}/v1/health"
echo "  Sidecar     : http://localhost:${SIDECAR_PORT}/healthz"
echo "  Mailpit UI  : http://localhost:${MAILPIT_PORT}"
echo "  RustFS S3   : http://localhost:${S3_PORT} (Console http://localhost:${S3_CONSOLE_PORT})"
echo "  Demo logins : admin@acme.test / rep@acme.test / manager@acme.test (password: Counterdesk123!)"
echo "  Logs dir    : $ROOT_DIR/logs/ (backend.log, frontend.log, sidecar.log, infra.log, startup.log)"
  echo "  Stop stack  : npm run local:down"
  echo "  (Servers are running detached in background — pass --follow to stream logs here.)"

if [ "${1:-}" = "--follow" ]; then
  tail -n 20 -f "$RUN_DIR/backend.log" "$RUN_DIR/frontend.log" "$RUN_DIR/sidecar.log"
fi
