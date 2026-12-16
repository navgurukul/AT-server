#!/usr/bin/env bash
# Replaces the staging database with a fresh copy of STUB's test data from Dev (database "dev").
# Only STUB's own tables are copied, because other products keep tables in that database too.
# Dev is only read, never changed. Production is never read: any other source is refused.
#
#   sudo /opt/stub/refresh-staging-db.sh
set -euo pipefail

BASE=/opt/stub
ENV_FILE="$BASE/staging.env"
SCHEMA_FILE="$BASE/src/src/db/schema.ts"
[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo)." >&2; exit 1; }

# Parts of a postgres://user:password@host:port/database?options URL.
host_of()  { local u="${1%%\?*}"; u="${u#*://}"; u="${u##*@}"; u="${u%%/*}"; echo "${u%%:*}"; }
db_of()    { local u="${1%%\?*}"; echo "${u##*/}"; }
# The same database for psql and pg_dump, without options that only the Node driver understands.
psql_url() { echo "${1%%\?*}?sslmode=require"; }

STAGING_URL=$(grep -m1 -E '^DATABASE_URL=' "$ENV_FILE" | cut -d= -f2- || true)
[ -n "$STAGING_URL" ] || { echo "DATABASE_URL is empty in $ENV_FILE" >&2; exit 1; }

# Dev is read through the settings of the running Dev container.
DEV_URL="${DEV_DATABASE_URL:-}"
if [ -z "$DEV_URL" ]; then
  for c in $(docker ps -q); do
    envs=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$c")
    url=$(grep -m1 -E '^DATABASE_URL=.*/dev([?]|$)' <<<"$envs" | cut -d= -f2- || true)
    if [ -n "$url" ]; then
      DEV_URL="$url"
      echo "Reading Dev through the settings of container $(docker inspect --format '{{.Name}}' "$c")"
      break
    fi
  done
fi
[ -n "$DEV_URL" ] || { echo "No running container uses the dev database. Set DEV_DATABASE_URL and run again." >&2; exit 1; }

# Guard rails: copy only from "dev", and replace only a database named stub_staging* that is
# on a different database server.
STAGING_DB=$(db_of "$STAGING_URL")
[ "$(db_of "$DEV_URL")" = dev ] \
  || { echo "Refusing: staging is filled only from the database 'dev', not '$(db_of "$DEV_URL")'." >&2; exit 1; }
[ "$(host_of "$STAGING_URL")" != "$(host_of "$DEV_URL")" ] \
  || { echo "Refusing: the staging DATABASE_URL points at the shared database server." >&2; exit 1; }
[[ "$STAGING_DB" =~ ^stub_staging[a-z0-9_]*$ ]] \
  || { echo "Refusing: the staging database must be named stub_staging (got '$STAGING_DB')." >&2; exit 1; }

# STUB's tables, as the code declares them.
TABLES=$(tr -s '[:space:]' ' ' < "$SCHEMA_FILE" | grep -oE "pgTable\( ?[\"'][a-z0-9_]+" \
  | sed -E "s/.*[\"']//" | sort -u | xargs)
[ -n "$TABLES" ] || { echo "Found no tables in $SCHEMA_FILE" >&2; exit 1; }

echo "Stopping stub-staging during the copy"
docker stop stub-staging >/dev/null 2>&1 || true
trap 'docker start stub-staging >/dev/null 2>&1 || true' EXIT

# The URLs reach the container as environment variables, so they never show in the process list.
SRC_URL=$(psql_url "$DEV_URL")
DST_URL=$(psql_url "$STAGING_URL")
staging_server="${STAGING_URL%%\?*}"
ADMIN_URL=$(psql_url "${staging_server%/*}/postgres")
export SRC_URL DST_URL ADMIN_URL STAGING_DB TABLES
docker run --rm -i --network host -e SRC_URL -e DST_URL -e ADMIN_URL -e STAGING_DB -e TABLES \
  postgres:16-alpine sh -s <<'COPY'
set -eu
set -o pipefail
sql() { psql -X -q -At -v ON_ERROR_STOP=1 "$@"; }
in_list="'$(echo "$TABLES" | sed "s/ /','/g")'"

# 1. Read everything from Dev first, so a failure here leaves staging as it was.
found=$(sql "$SRC_URL" -c "
  SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p','m') AND c.relname IN ($in_list) ORDER BY 1" | xargs)
[ -n "$found" ] || { echo "Dev has none of STUB's tables" >&2; exit 1; }
for t in $TABLES; do
  case " $found " in *" $t "*) ;; *) echo "Not in Dev, so not in staging either: $t" ;; esac
done
sql "$SRC_URL" -c "
  SELECT format('CREATE TYPE public.%I AS ENUM (%s);', t.typname,
                string_agg(quote_literal(e.enumlabel), ', ' ORDER BY e.enumsortorder))
  FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public' AND EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
    WHERE cn.nspname = 'public' AND c.relname IN ($in_list) AND a.atttypid IN (t.oid, t.typarray))
  GROUP BY t.typname" > /tmp/types.sql
set --
for t in $found; do set -- "$@" -t "public.$t"; done
echo "Reading $(echo "$found" | wc -w | xargs) STUB tables from Dev"
pg_dump --no-owner --no-privileges "$@" -d "$SRC_URL" > /tmp/tables.sql

# 2. Replace the staging database.
echo "Writing them to $STAGING_DB"
sql "$ADMIN_URL" -c "DROP DATABASE IF EXISTS \"$STAGING_DB\" WITH (FORCE)"
sql "$ADMIN_URL" -c "CREATE DATABASE \"$STAGING_DB\""
sql "$DST_URL" --single-transaction -f /tmp/types.sql -f /tmp/tables.sql > /dev/null

# 3. Staging must never post in a real channel, so drop the projects' channel links.
sql "$DST_URL" -c "UPDATE public.projects SET slack_channel_id = NULL, discord_channel_id = NULL"
sql "$DST_URL" -c "SELECT format('Staging now has %s users, %s projects and %s leave requests.',
  (SELECT count(*) FROM public.users), (SELECT count(*) FROM public.projects), (SELECT count(*) FROM public.leave_requests))"
COPY

echo "Done: $STAGING_DB holds Dev's STUB data as of $(date '+%Y-%m-%d %H:%M %Z')."
