#!/usr/bin/env bash
# Builds one commit of the STUB backend and runs it as the container of an environment.
#
# install.sh copies this file to /opt/stub/deploy.sh. GitHub runs it through the SSM
# document "Stub-DeployBackend"; you can also run it by hand:
#   sudo /opt/stub/deploy.sh staging <full commit sha>
#
# If the new version does not pass its health check, the previous version is put back.
set -euo pipefail

ENVIRONMENT="${1:-}"
SHA="${2:-}"

case "$ENVIRONMENT" in
  staging) HOST_PORT=9910 ;;
  *) echo "Unknown environment '$ENVIRONMENT' (allowed: staging)" >&2; exit 2 ;;
esac
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full 40-character commit SHA, got '$SHA'" >&2; exit 2; }

REPO_URL="https://github.com/navgurukul/AT-server.git"
BASE=/opt/stub
SRC="$BASE/src"
ENV_FILE="$BASE/$ENVIRONMENT.env"
NAME="stub-$ENVIRONMENT"
IMAGE="stub-api:$ENVIRONMENT-${SHA:0:12}"

grep -qE '^DATABASE_URL=.+' "$ENV_FILE" 2>/dev/null \
  || { echo "$ENV_FILE is missing or has no DATABASE_URL (see deploy/README.md)" >&2; exit 2; }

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

PREVIOUS_IMAGE=$(docker inspect --format '{{.Config.Image}}' "$NAME" 2>/dev/null || true)

start() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --restart unless-stopped \
    --env-file "$ENV_FILE" \
    -p "127.0.0.1:$HOST_PORT:3000" \
    --memory 1g \
    --log-opt max-size=20m --log-opt max-file=3 \
    --label "stub.environment=$ENVIRONMENT" --label "stub.sha=$SHA" \
    "$1" >/dev/null
}

healthy() {
  for _ in $(seq 1 45); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$HOST_PORT/api/v1/health"; then return 0; fi
    sleep 2
  done
  return 1
}

echo "==> Starting $NAME"
start "$IMAGE"
if healthy; then
  echo "==> $NAME is up on ${SHA:0:12}"
  # Keep the three newest images of this environment.
  docker images --format '{{.CreatedAt}}|{{.Repository}}:{{.Tag}}' stub-api \
    | grep "|stub-api:$ENVIRONMENT-" | sort -r | tail -n +4 | cut -d'|' -f2 \
    | xargs -r docker rmi >/dev/null 2>&1 || true
  exit 0
fi

echo "!! The new version did not pass its health check. Its last log lines:" >&2
docker logs --tail 40 "$NAME" 2>&1 | sed 's/^/   /' >&2 || true
if [ -n "$PREVIOUS_IMAGE" ] && [ "$PREVIOUS_IMAGE" != "$IMAGE" ]; then
  echo "==> Putting back $PREVIOUS_IMAGE" >&2
  start "$PREVIOUS_IMAGE"
  if healthy; then echo "==> The previous version is running again" >&2; fi
fi
exit 1
