#!/usr/bin/env bash
# Builds one commit of the STUB backend and makes it the running Dev API
# (https://navtrack.navgurukul.org).
#
# install.sh copies this file to /opt/stub/deploy.sh. GitHub runs it through the SSM document
# "Stub-DeployBackend"; you can also run it by hand:
#   sudo /opt/stub/deploy.sh dev <full commit sha>
#
# The new version is first started next to the running one and checked. Only if it answers does
# it take over, so a broken version never replaces a working one.
set -euo pipefail
export HOME="${HOME:-/root}"   # not set when SSM runs this

ENVIRONMENT="${1:-}"
SHA="${2:-}"
[ "$ENVIRONMENT" = dev ] || { echo "Unknown environment '$ENVIRONMENT' (allowed: dev)" >&2; exit 2; }
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full 40-character commit SHA, got '$SHA'" >&2; exit 2; }

REPO_URL="https://github.com/navgurukul/AT-server.git"
BASE=/opt/stub
SRC="$BASE/src"
ENV_FILE="$BASE/dev.env"
PORT_FILE="$BASE/dev.port"
NAME=stub-dev
PREVIOUS=stub-dev-previous
CANDIDATE=stub-dev-candidate
IMAGE="stub-api:dev-${SHA:0:12}"

[ -f "$ENV_FILE" ] && [ -f "$PORT_FILE" ] \
  || { echo "Not set up yet: run deploy/server/install.sh first (see deploy/README.md)" >&2; exit 2; }
HOST_PORT=$(cat "$PORT_FILE")
grep -qE '^DATABASE_URL=.*/dev([?]|$)' "$ENV_FILE" \
  || { echo "Refusing: DATABASE_URL in $ENV_FILE is not the dev database" >&2; exit 2; }

# One deploy at a time.
exec 9>"$BASE/.deploy.lock"
flock -w 900 9 || { echo "Another deploy is still running" >&2; exit 1; }

echo "==> Fetching $SHA"
[ -d "$SRC/.git" ] || git clone --quiet "$REPO_URL" "$SRC"
git -C "$SRC" fetch --quiet origin "$SHA" 2>/dev/null \
  || git -C "$SRC" fetch --quiet origin '+refs/heads/*:refs/remotes/origin/*'
git -C "$SRC" checkout --quiet --force --detach "$SHA"
git -C "$SRC" clean -qfdx

echo "==> Building $IMAGE"
docker build -t "$IMAGE" "$SRC" 2>&1 | tail -n 20

run() { # name, port mapping, restart policy
  docker run -d --name "$1" -p "$2" --restart "$3" --env-file "$ENV_FILE" --memory 1g \
    --log-opt max-size=20m --log-opt max-file=3 \
    --label stub.environment=dev --label "stub.sha=$SHA" "$IMAGE" >/dev/null
}
healthy() { # host port
  for _ in $(seq 1 45); do
    if curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$1/api/v1/health" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
show_logs() {
  echo "!! $1 Its last log lines:" >&2
  docker logs --tail 40 "$2" 2>&1 | sed 's/^/   /' >&2 || true
}

echo "==> Applying new database changes"
# They run before the switch, so a change must also work for the version that is still running.
docker run --rm --env-file "$ENV_FILE" "$IMAGE" node scripts/apply-sql.mjs \
  || { echo "!! A database change failed. Dev still runs the old version." >&2; exit 1; }

echo "==> Checking the new version next to the running one"
docker rm -f "$CANDIDATE" >/dev/null 2>&1 || true
trap 'docker rm -f "$CANDIDATE" >/dev/null 2>&1 || true' EXIT
run "$CANDIDATE" 127.0.0.1::3000 no
check_port=$(docker port "$CANDIDATE" 3000/tcp | head -n1 | sed 's/.*://')
if ! healthy "$check_port"; then
  show_logs "The new version did not start. Dev still runs the old version." "$CANDIDATE"
  exit 1
fi
docker rm -f "$CANDIDATE" >/dev/null

# What serves Dev now: our own container, or on the first deploy the one started by hand.
current=$(docker ps --filter "publish=$HOST_PORT" --format '{{.Names}}' | head -n1)
policy=no
if [ -n "$current" ]; then
  # Never stop anything that is not Dev.
  current_env=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$current")
  grep -qE '^DATABASE_URL=.*/dev([?]|$)' <<<"$current_env" \
    || { echo "Refusing: port $HOST_PORT belongs to '$current', which does not use the dev database" >&2; exit 1; }
  policy=$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$current")
fi

echo "==> Switching Dev to ${SHA:0:12}"
kept=""
if [ -n "$current" ]; then
  docker update --restart=no "$current" >/dev/null
  docker stop "$current" >/dev/null
  kept="$current"
fi
if [ "$current" = "$NAME" ]; then
  docker rm -f "$PREVIOUS" >/dev/null 2>&1 || true
  docker rename "$NAME" "$PREVIOUS"
  kept="$PREVIOUS"
else
  docker rm -f "$NAME" >/dev/null 2>&1 || true
fi

if run "$NAME" "$HOST_PORT:3000" unless-stopped && healthy "$HOST_PORT"; then
  echo "==> Dev is up on ${SHA:0:12}${kept:+ (the version before it is kept, stopped, as '$kept')}"
  # Keep the three newest images.
  docker images --format '{{.CreatedAt}}|{{.Repository}}:{{.Tag}}' stub-api \
    | grep '|stub-api:dev-' | sort -r | tail -n +4 | cut -d'|' -f2 \
    | xargs -r docker rmi >/dev/null 2>&1 || true

  # Dev runs no nightly jobs, so the leave policy job runs here. What it did is not printed:
  # this output ends up in GitHub's public logs.
  if docker exec "$NAME" test -f dist/cli/leave-policy.js; then
    echo "==> Running the leave policy job"
    docker exec "$NAME" node dist/cli/leave-policy.js --apply >/dev/null \
      || { echo "!! The leave policy job failed. Dev is up, but leave balances were not updated." >&2; exit 1; }
  fi
  exit 0
fi

show_logs "The new version stopped answering after the switch." "$NAME"
docker rm -f "$NAME" >/dev/null 2>&1 || true
if [ -n "$kept" ]; then
  echo "==> Putting the version before it back" >&2
  [ "$kept" = "$PREVIOUS" ] && docker rename "$PREVIOUS" "$NAME" && kept="$NAME"
  docker update --restart="${policy:-no}" "$kept" >/dev/null
  docker start "$kept" >/dev/null
  if healthy "$HOST_PORT"; then echo "==> Dev runs the old version again" >&2; fi
fi
exit 1
