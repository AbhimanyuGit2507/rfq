#!/bin/sh
# Everything that is done on the production server, so that nobody has to remember the version and the files.
#   sh scripts/server.sh start             builds and starts the version that is checked out
#   sh scripts/server.sh back <version>    starts an earlier version again, without touching the database
#   sh scripts/server.sh logs worker       any other command goes to docker compose: ps, logs, exec, run, stop
# See docs/runbooks/going-live.md.
set -eu
cd "$(dirname "$0")/.."

ENV_FILE=infra/production.env
RUNNING=infra/.version
[ -f "$ENV_FILE" ] || { echo "There is no $ENV_FILE. Copy infra/production.env.example and fill it in." >&2; exit 1; }
# Docker replaces $ in a value that has no single quotes, so a password would arrive cut off.
if grep -nE "^[A-Za-z_][A-Za-z0-9_]*=[^'].*\\$" "$ENV_FILE" | cut -d= -f1 | grep .; then
  echo "These lines of $ENV_FILE have a \$ in the value. Put the value in single quotes." >&2
  exit 1
fi

compose() {
  docker compose --env-file "$ENV_FILE" -f infra/docker-compose.prod.yml ${COMPOSE_EXTRA:+-f "$COMPOSE_EXTRA"} "$@"
}
now() { cat "$RUNNING" 2>/dev/null || echo none; }

# In this order: the reader first, because the worker needs it, and the web server last. Each has to answer before the next.
replace() {
  compose up -d --no-build --no-deps --wait sidecar
  compose up -d --no-build --no-deps --wait api worker
  compose up -d --no-build --no-deps web
  echo "$VERSION" > "$RUNNING"
  echo "Version $VERSION runs."
}

case "${1:-}" in
  start)
    VERSION=${VERSION:-$(git rev-parse --short HEAD)}
    export VERSION
    grep -q '^COMPANY_NAME=.' "$ENV_FILE" || echo 'COMPANY_NAME is empty, so the public pages do not say who runs them.' >&2
    compose build
    # The version that runs now keeps running until the database is ready for the new one.
    if ! compose run --rm --no-deps release; then
      echo "The database could not be prepared. Version $(now) still runs. See \"When the database step fails\" in docs/runbooks/going-live.md." >&2
      exit 1
    fi
    replace
    ;;
  back)
    VERSION=${2:?Which version? \"docker images counterdesk-backend\" lists them}
    export VERSION
    for image in backend sidecar web; do
      docker image inspect "counterdesk-$image:$VERSION" > /dev/null || { echo "There is no image counterdesk-$image:$VERSION on this server." >&2; exit 1; }
    done
    replace
    ;;
  '')
    sed -n '2,6s/^# \{0,1\}//p' "$0"
    exit 1
    ;;
  *)
    VERSION=${VERSION:-$(now)}
    export VERSION
    compose "$@"
    ;;
esac
