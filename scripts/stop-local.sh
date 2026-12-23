#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_DIR="$ROOT_DIR/logs/pids"
KEEP_DOCKER=false

if [ "${1:-}" = "--keep-docker" ]; then
  KEEP_DOCKER=true
fi

stop_pid_file() {
  local name="$1"
  local file="$PID_DIR/$name.pid"
  if [ -f "$file" ]; then
    local pid
    pid="$(cat "$file")"
    if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
      # Terminate process group or child tree cleanly
      pkill -TERM -P "$pid" >/dev/null 2>&1 || true
      kill -TERM "$pid" >/dev/null 2>&1 || true
      sleep 1
      pkill -KILL -P "$pid" >/dev/null 2>&1 || true
      kill -KILL "$pid" >/dev/null 2>&1 || true
    fi
    rm -f "$file"
  fi
}

stop_pid_file "frontend"
stop_pid_file "backend"
stop_pid_file "sidecar-logs"
stop_pid_file "infra-logs"

# Sweep any grandchild Vite/backend processes from this workspace
pkill -TERM -f "$ROOT_DIR/node_modules/.bin/vite" >/dev/null 2>&1 || true
pkill -TERM -f "$ROOT_DIR/backend/dist/main.js" >/dev/null 2>&1 || true
sleep 0.5
pkill -KILL -f "$ROOT_DIR/node_modules/.bin/vite" >/dev/null 2>&1 || true
pkill -KILL -f "$ROOT_DIR/backend/dist/main.js" >/dev/null 2>&1 || true

if [ "$KEEP_DOCKER" = false ]; then
  echo "[counterdesk] Stopping Docker infrastructure..."
  docker compose -f "$ROOT_DIR/infra/docker-compose.yml" down
fi

echo "[counterdesk] Local processes stopped."

