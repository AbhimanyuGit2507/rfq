#!/bin/sh
# Everything that is done on the production server, so that nobody has to remember the version and the files.
#   sh scripts/server.sh init              asks for the settings and writes infra/production.env
#   sh scripts/server.sh check             tries everything the settings point to
#   sh scripts/server.sh start             builds and starts the version that is checked out
#   sh scripts/server.sh back <version>    starts an earlier version again, without touching the database
#   sh scripts/server.sh logs worker       any other command goes to docker compose: ps, logs, exec, run, stop
# See docs/runbooks/going-live.md and running.md.
set -eu
cd "$(dirname "$0")/.."

ENV_FILE=infra/production.env
RUNNING=infra/.version
[ "${1:-}" != init ] || exec sh scripts/init-production.sh
[ -f "$ENV_FILE" ] || { echo "There is no $ENV_FILE. Make it with: sh scripts/server.sh init" >&2; exit 1; }
# Docker replaces $ in a value that has no single quotes, so a password would arrive cut off.
if grep -nE "^[A-Za-z_][A-Za-z0-9_]*=[^'].*\\$" "$ENV_FILE" | cut -d= -f1 | grep .; then
  echo "These lines of $ENV_FILE have a \$ in the value. Put the value in single quotes." >&2
  exit 1
fi

compose() {
  docker compose --env-file "$ENV_FILE" -f infra/docker-compose.prod.yml ${COMPOSE_EXTRA:+-f "$COMPOSE_EXTRA"} "$@"
}
now() { cat "$RUNNING" 2>/dev/null || echo none; }
setting() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d "'\""; }

# What only the server itself can see. The rest is in scripts/check-server.mjs.
check_host() {
  folder=$(docker info -f '{{.DockerRootDir}}')
  free=$(df -Pk "$folder" 2>/dev/null | awk 'NR == 2 { print int($4 / 1048576) }')
  if [ "${free:-0}" -ge 10 ]; then echo "good  Disk: $free GB free"; else
    echo "fix   Disk: ${free:-0} GB free, and a new version needs about 10. Delete old images, see docs/runbooks/running.md"; failed=1
  fi

  site=$(setting SITE_ADDRESS)
  case $site in '' | :*) ;; *)
    points_to=$(getent ahostsv4 "$site" | awk '{ print $1; exit }') || true
    if [ -z "$points_to" ]; then
      echo "look  Address: $site is not in the DNS yet. Add an A record with the public address of this server"
    elif hostname -I 2>/dev/null | tr ' ' '\n' | grep -qxF "$points_to"; then
      echo "good  Address: $site points to this server"
    else
      echo "look  Address: $site points to $points_to. Compare it with the public address in your server provider's console"
    fi ;;
  esac

  [ "$(now)" != none ] || return 0
  web=$(setting WEB_BASE_URL)
  for path in /v1/health /v1/health/worker; do
    if curl -sf -m 20 -o /dev/null "$web$path"; then echo "good  Running: $web$path answers"; else
      echo "fix   Running: $web$path does not answer. See: sh scripts/server.sh ps"; failed=1
    fi
  done
}

# In this order: the reader first, because the worker needs it, and the web server last. Each has to answer before the next.
replace() {
  compose up -d --no-build --no-deps --wait sidecar
  compose up -d --no-build --no-deps --wait api worker
  compose up -d --no-build --no-deps web
  echo "$VERSION" > "$RUNNING"
  echo "Version $VERSION runs."
}

case "${1:-}" in
  check)
    VERSION=${VERSION:-$(now)}
    [ "$VERSION" != none ] || VERSION=$(git rev-parse --short HEAD)
    export VERSION
    if ! docker image inspect "counterdesk-backend:$VERSION" > /dev/null 2>&1; then
      echo 'Building the image that the check runs in. This takes some minutes, and "start" uses it again.'
      compose build --quiet release
    fi
    failed=0
    check_host
    # The script comes from here, because an image from before it has none.
    compose --progress quiet run --rm --no-deps -T -v "$PWD/scripts/check-server.mjs:/app/scripts/check-server.mjs:ro" release node scripts/check-server.mjs || failed=1
    exit $failed
    ;;
  start)
    VERSION=${VERSION:-$(git rev-parse --short HEAD)}
    export VERSION
    grep -q '^COMPANY_NAME=.' "$ENV_FILE" || echo 'COMPANY_NAME is empty, so the public pages do not say who runs them.' >&2
    compose build
    # The version that runs now keeps running until the database is ready for the new one.
    if ! compose run --rm --no-deps release; then
      echo "The database could not be prepared. Version $(now) still runs. See \"When the database step fails\" in docs/runbooks/running.md." >&2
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
    sed -n '2,8s/^# \{0,1\}//p' "$0"
    exit 1
    ;;
  *)
    VERSION=${VERSION:-$(now)}
    export VERSION
    compose "$@"
    ;;
esac
