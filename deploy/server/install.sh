#!/usr/bin/env bash
# Prepares the STUB server for automatic Dev deploys. deploy/aws/setup-dev.sh runs it there.
#
# It finds the running Dev container, saves its settings to /opt/stub/dev.env with the daily
# jobs and outgoing messages switched off, and installs the deploy script. It only looks at
# running containers: nothing is stopped, restarted or changed. Safe to run again.
set -euo pipefail
export HOME="${HOME:-/root}"

BASE=/opt/stub
ENV_FILE="$BASE/dev.env"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo)." >&2; exit 1; }
for cmd in docker git curl flock python3; do
  command -v "$cmd" >/dev/null || { echo "$cmd is not installed." >&2; exit 1; }
done

env_of() { docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1"; }
uses_dev_database() { local e; e=$(env_of "$1"); grep -qE '^DATABASE_URL=.*/dev([?]|$)' <<<"$e"; }
is_stub_api() { # host port
  local docs
  docs=$(curl -fsS -m 10 "http://127.0.0.1:$1/docs-json" 2>/dev/null) || return 1
  grep -q '"title":"Activity Tracker API"' <<<"$docs"
}

# The Dev API is the container that uses the dev database and answers as the STUB API.
found=()
for name in $(docker ps --format '{{.Names}}'); do
  uses_dev_database "$name" || continue
  port=$(docker port "$name" 3000/tcp 2>/dev/null | head -n1 | sed 's/.*://' || true)
  if [ -z "$port" ] || ! is_stub_api "$port"; then continue; fi
  found+=("$name:$port")
done
if [ "${#found[@]}" -ne 1 ]; then
  echo "Expected exactly one running Dev container, found ${#found[@]}: ${found[*]:-none}" >&2
  echo "Nothing was changed. Running containers:" >&2
  docker ps --format '  {{.Names}}  {{.Ports}}' >&2
  exit 1
fi
DEV="${found[0]%:*}"
PORT="${found[0]##*:}"
echo "Dev is container '$DEV' on port $PORT"

install -d -m 700 "$BASE"
install -m 700 "$HERE/deploy.sh" "$BASE/deploy.sh"
echo "$PORT" > "$BASE/dev.port"

if [ -f "$ENV_FILE" ]; then
  echo "$ENV_FILE already exists; left as it is."
else
  # Docker reads one setting per line from a file. The Google key is the only one that can span
  # several lines, and the app reads "\n" in it as a line break, so it is saved on one line.
  settings=$(docker inspect --format '{{json .Config.Env}}' "$DEV" | python3 -c '
import json, sys
for entry in json.load(sys.stdin) or []:
    name, _, value = entry.partition("=")
    if name == "GOOGLE_SA_PRIVATE_KEY":
        value = value.replace("\r", "").replace("\n", "\\n")
    if "\n" in value or "\r" in value:
        print("Left out %s: it spans several lines and the app does not use it that way." % name, file=sys.stderr)
        continue
    print("%s=%s" % (name, value))
')
  (
    umask 077
    {
      echo "# STUB Dev settings, read by /opt/stub/deploy.sh on every deploy. Private: holds secrets."
      echo "# Dev runs no daily jobs and sends no Slack, Discord, email or Google Sheets updates."
      echo "# To test one of those, set it to true and deploy again."
      echo "CRON_ENABLED=false"
      echo "OUTBOUND_ENABLED=false"
      echo "# The 2027 leave policy starts early on Dev, so that it can be tried."
      echo "LEAVE_POLICY_2027_FROM=2026-12-01"
      echo "# Copied from container '$DEV':"
      grep -vE '^(PATH|HOME|HOSTNAME|PORT|NODE_VERSION|YARN_VERSION|CRON_ENABLED|OUTBOUND_ENABLED|LEAVE_POLICY_2027_FROM)=' <<<"$settings"
    } > "$ENV_FILE.new"
    mv "$ENV_FILE.new" "$ENV_FILE"
  )
  echo "Saved its settings to $ENV_FILE"
fi
echo "The server is ready. Dev itself was not touched."
