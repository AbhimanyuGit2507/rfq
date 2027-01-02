#!/bin/sh
# Writes infra/production.env: asks for what nobody can work out and makes the rest. Run it as "sh scripts/server.sh init".
# Run it again to fill in what is still empty. What is there stays as it is.
# A value that is set in the environment under its name is taken from there, for automatic checks.
set -eu
cd "$(dirname "$0")/.."
ENV_FILE=infra/production.env

stop() { echo "$1" >&2; exit 1; }
command -v openssl > /dev/null || stop 'Install openssl first.'

umask 077
[ -f "$ENV_FILE" ] || cp infra/production.env.example "$ENV_FILE"
chmod 600 "$ENV_FILE"
trap '[ ! -t 0 ] || stty echo' EXIT
trap 'exit 1' INT TERM

get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed "s/^'\(.*\)'\$/\1/; s/^\"\(.*\)\"\$/\1/"; }
missing() { [ -z "$(get "$1")" ]; }

# Saved one by one, so that an interrupted run goes on where it stopped.
put() {
  case $2 in
    *"'"*) case $2 in *[\"\$\\]*) stop "$1 has an apostrophe together with \", \$ or \\. Write it into $ENV_FILE by hand." ;; esac
      quoted="\"$2\"" ;;
    *[!A-Za-z0-9_./:@%+=,?\&-]*) quoted="'$2'" ;;
    *) quoted=$2 ;;
  esac
  content=$(QUOTED=$quoted awk -v name="$1=" '
    !done && $0 == name { print name ENVIRON["QUOTED"]; done = 1; next }
    { print }
    END { if (!done) print name ENVIRON["QUOTED"] }' "$ENV_FILE")
  printf '%s\n' "$content" > "$ENV_FILE"
}

# ask <name> <show or hide> <pattern it has to match> <default> <question>: leaves the answer in $value
ask() {
  eval "value=\${$1:-}"
  if [ -z "$value" ] && [ -t 0 ]; then
    while :; do
      printf '%s%s: ' "$5" "${4:+ [$4]}"
      if [ "$2" = hide ]; then
        stty -echo; IFS= read -r value || exit 1; stty echo
        echo '(not shown)'
      else
        IFS= read -r value || exit 1
      fi
      value=${value:-$4}
      ! fits "$3" || return 0
      echo 'That does not fit. Once more.'
    done
  fi
  value=${value:-$4}
  fits "$3" || stop "$1 is missing or does not fit. It is: $5"
}
fits() { [ "$(printf '%s\n' "$value" | wc -l)" -eq 1 ] && printf '%s\n' "$value" | grep -qE "^($1)\$"; }
ask_missing() { ! missing "$1" || { ask "$@"; [ -z "$value" ] || put "$1" "$value"; }; }

[ ! -t 0 ] || echo 'Enter takes what is in [brackets]. "May stay empty" can be filled in later by running this again.'

if missing SITE_ADDRESS; then
  ask SITE_ADDRESS show '(https://)?[A-Za-z0-9.-]+\.[A-Za-z0-9-]+/?|:80' '' 'Web address of Counterdesk, such as quotes.your-domain.com'
  value=${value#https://}
  put SITE_ADDRESS "${value%/}"
fi
site=$(get SITE_ADDRESS)
if missing WEB_BASE_URL; then
  case $site in
    :*) ask WEB_BASE_URL show 'https?://[^/ ]+' '' 'The address people open, with https://' ;;
    *) value=https://$site ;;
  esac
  put WEB_BASE_URL "$value"
fi
web=$(get WEB_BASE_URL)
for name in APP_BASE_URL CORS_ORIGINS; do ! missing $name || put $name "$web"; done

# Without DATABASE_URL only: once the roles have their passwords, new ones here would lock the app out.
if missing DATABASE_URL; then
  admin=$(get ADMIN_DATABASE_URL)
  if [ -z "$admin" ]; then
    ask ADMIN_DATABASE_URL hide 'postgres(ql)?://[^:/ ]+:[^@/?# ]+@[^@/ ]+/[^/? ]+(\?.*)?' '' 'Admin address of the database, postgresql://user:password@host:5432/name'
    admin=$value
  fi
  place=${admin##*@}
  place=${place%%\?*}
  host=${place%%[:/]*}
  encrypted=yes
  case $admin in
    *sslmode=disable*) encrypted=no ;;
    *sslmode=*) ;;
    # A name without a dot is another container, and the others are never on the internet.
    *) case $host in
        127.* | 10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | *.internal | *.local) encrypted=no ;;
        *.*) ;;
        *) encrypted=no ;;
      esac ;;
  esac
  app_end='' migrate_end=''
  if [ $encrypted = yes ]; then
    app_end='?sslmode=verify-full' migrate_end='?sslmode=require&sslaccept=strict'
    if [ -f infra/certs/ca.pem ]; then
      migrate_end="$migrate_end&sslcert=/certs/ca.pem"
      ! missing NODE_EXTRA_CA_CERTS || put NODE_EXTRA_CA_CERTS /certs/ca.pem
    fi
  fi
  if missing ADMIN_DATABASE_URL; then
    [ $encrypted = no ] || admin=${admin%%\?*}$app_end
    put ADMIN_DATABASE_URL "$admin"
  fi
  for name in CD_APP_PASSWORD CD_MIGRATOR_PASSWORD CD_BACKUP_PASSWORD; do ! missing $name || put $name "$(openssl rand -hex 24)"; done
  put DATABASE_MIGRATE_URL "postgresql://cd_migrator:$(get CD_MIGRATOR_PASSWORD)@$place$migrate_end"
  put DATABASE_URL "postgresql://cd_app:$(get CD_APP_PASSWORD)@$place$app_end"
fi

ask_missing REDIS_URL hide 'rediss?://[^ ]+' '' 'Address of Redis, rediss://user:password@host:6379'

ask_missing S3_ENDPOINT show 'https?://[^ ]+' '' 'Address of the file storage, such as https://s3.us-east-1.amazonaws.com'
endpoint=$(get S3_ENDPOINT)
! missing STORAGE_ORIGIN || put STORAGE_ORIGIN "$(printf '%s\n' "$endpoint" | sed -E 's#^(https?://[^/]+).*#\1#')"
region=$(printf '%s\n' "$endpoint" | sed -nE 's#^https?://s3[.-]([a-z0-9-]+)\.amazonaws\.com.*#\1#p')
ask_missing S3_REGION show '[a-z0-9-]+' "${region:-us-east-1}" 'Region of the storage'
ask_missing S3_BUCKET show '[a-z0-9.-]+' counterdesk 'Name of the bucket'
ask_missing S3_ACCESS_KEY show '[^ ]+' '' 'Access key of the storage'
ask_missing S3_SECRET_KEY hide '[^ ]+' '' 'Secret key of the storage'

default=''
case $site in :*) ;; *) default=in.$site ;; esac
ask_missing INTAKE_DOMAIN show '[A-Za-z0-9.-]+\.[A-Za-z0-9-]+' "$default" "Domain that receives buyers' mail"

ask_missing LLM_PRIMARY_PROVIDER show 'openai|anthropic|gemini|groq' '' 'AI provider: openai, anthropic, gemini or groq'
ask_missing LLM_PRIMARY_API_KEY hide '[^ ]+' '' 'API key of the AI provider'
[ "$(get LLM_PRIMARY_PROVIDER)" != gemini ] || ask_missing LLM_PRIMARY_MODEL show '[^ ]+' '' 'Name of the Gemini model'

ask_missing COMPANY_NAME show '.*' '' 'Legal name of your company, for the public pages (may stay empty)'
ask_missing COMPANY_ADDRESS show '.*' '' 'Its postal address in one line (may stay empty)'
ask_missing COMPANY_EMAIL show '([^ @]+@[^ @]+)?' '' 'Its email address (may stay empty)'
email=$(get COMPANY_EMAIL)
! missing SUPPORT_EMAIL || [ -z "$email" ] || put SUPPORT_EMAIL "$email"

# Every byte as %XX, because a password can hold any character.
encoded() { printf %s "$1" | od -An -v -tx1 | tr -d ' \n' | sed 's/../%&/g'; }
if missing SES_REGION && missing SMTP_URL; then
  if [ -n "${SMTP_URL:-}" ] || [ ! -t 0 ]; then
    ask_missing SMTP_URL hide '(smtps?://[^ ]+)?' '' 'Outgoing mail server, smtps://user:password@host:465'
  else
    ask SMTP_HOST show '[A-Za-z0-9.-]*' '' 'Outgoing mail server, such as smtp.your-provider.com (may stay empty, also for Amazon SES)'
    server=$value
    if [ -n "$server" ]; then
      ask SMTP_PORT show '[0-9]+' 465 'Its port'
      port=$value
      ask SMTP_USER show '.+' '' 'User name there'
      user=$value
      ask SMTP_PASSWORD hide '.+' '' 'Password there'
      # Port 465 is encrypted from the start, the others switch to it or do not send.
      start=smtp end='/?requireTLS=true'
      [ "$port" != 465 ] || start=smtps end=''
      put SMTP_URL "$start://$(encoded "$user"):$(encoded "$value")@$server:$port$end"
    fi
  fi
fi
if ! missing SES_REGION || ! missing SMTP_URL; then
  ask_missing MAIL_FROM show '.*[^ @]+@[^ @]+' "${email:+Counterdesk <$email>}" 'Sender of these mails, such as Counterdesk <hello@your-domain.com>'
  ! missing PILOT_REQUESTS_TO || [ -z "$email" ] || put PILOT_REQUESTS_TO "$email"
fi

for name in TOKEN_ENCRYPTION_KEY SESSION_SECRET INTERNAL_API_KEY INBOUND_MAIL_WEBHOOK_SECRET; do
  ! missing $name || put $name "$(openssl rand -hex 32)"
done

echo "$ENV_FILE is filled in. Keep a copy of it in your password manager: without TOKEN_ENCRYPTION_KEY every mailbox has to be connected again."
echo 'Next: sh scripts/server.sh check'
