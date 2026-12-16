#!/usr/bin/env bash
# One-time setup of STUB staging on the STUB server. Run as root from a checkout of the repo:
#   sudo git clone https://github.com/navgurukul/AT-server.git /opt/stub/src
#   sudo bash /opt/stub/src/deploy/server/install.sh
#
# It installs the deploy scripts, creates /opt/stub/staging.env, adds the nginx site for
# the staging API and gets its HTTPS certificate. Safe to run again.
set -euo pipefail

HOST="${STAGING_API_HOST:-stub-staging-api.navgurukul.org}"
PORT=9910
BASE=/opt/stub
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ "$(id -u)" = 0 ] || { echo "Run this as root (sudo)." >&2; exit 1; }
for cmd in docker nginx git curl openssl flock; do
  command -v "$cmd" >/dev/null || { echo "$cmd is not installed." >&2; exit 1; }
done

install -d -m 700 "$BASE"
install -m 700 "$HERE/deploy.sh" "$BASE/deploy.sh"
install -m 700 "$HERE/refresh-staging-db.sh" "$BASE/refresh-staging-db.sh"
echo "Installed $BASE/deploy.sh and $BASE/refresh-staging-db.sh"

# The production STUB container: the one whose database is stub_prod.
prod_container() {
  local c envs
  for c in $(docker ps -q); do
    envs=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$c")
    if grep -qE '^DATABASE_URL=.*/stub_prod([?]|$)' <<<"$envs"; then echo "$c"; return 0; fi
  done
  return 1
}

# 1. Settings for the staging container. Secrets live only in this file.
ENV_FILE="$BASE/staging.env"
if [ -f "$ENV_FILE" ]; then
  echo "$ENV_FILE already exists; left as it is."
else
  # Staging's frontend uses the production Google sign-in client, so the backend must check
  # sign-ins against the same client. Copy it from the production container.
  google_id=""; google_secret=""
  if c=$(prod_container); then
    envs=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$c")
    google_id=$(grep -m1 '^GOOGLE_CLIENT_ID=' <<<"$envs" | cut -d= -f2- || true)
    google_secret=$(grep -m1 '^GOOGLE_CLIENT_SECRET=' <<<"$envs" | cut -d= -f2- || true)
    echo "Copied the Google sign-in client from container $(docker inspect --format '{{.Name}}' "$c")"
  fi
  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# STUB staging, read by /opt/stub/deploy.sh. Keep this file private: it holds secrets.
# CRON_ENABLED and OUTBOUND_ENABLED must stay false: staging never runs the daily jobs and
# never sends Slack, Discord, email or Google Sheets updates.
NODE_ENV=production
CRON_ENABLED=false
OUTBOUND_ENABLED=false
# Paste the staging database URL printed by deploy/aws/setup-staging.sh:
DATABASE_URL=
GOOGLE_CLIENT_ID=$google_id
GOOGLE_CLIENT_SECRET=$google_secret
JWT_ACCESS_SECRET=$(openssl rand -hex 32)
JWT_REFRESH_SECRET=$(openssl rand -hex 32)
EOF
  )
  echo "Created $ENV_FILE. Fill in DATABASE_URL before the first deploy."
  [ -n "$google_id" ] || echo "No production container found: fill in GOOGLE_CLIENT_ID by hand."
fi

# 2. nginx site: https://$HOST -> the staging container on 127.0.0.1:$PORT
if [ -d /etc/nginx/sites-available ]; then
  SITE=/etc/nginx/sites-available/stub-staging; LINK=/etc/nginx/sites-enabled/stub-staging
else
  SITE=/etc/nginx/conf.d/stub-staging.conf; LINK=""
fi
if [ -f "$SITE" ]; then
  echo "nginx site $SITE already exists; left as it is."
else
  cat > "$SITE" <<EOF
# STUB staging API -> container stub-staging on 127.0.0.1:$PORT (written by deploy/server/install.sh)
server {
    listen 80;
    server_name $HOST;
    client_max_body_size 25m;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
    }
}
EOF
  if [ -n "$LINK" ]; then ln -sf "$SITE" "$LINK"; fi
  nginx -t
  systemctl reload nginx
  echo "Added the nginx site for $HOST"
fi

# 3. HTTPS certificate (Let's Encrypt, like the other STUB hosts on this server)
if ! command -v certbot >/dev/null; then
  echo "certbot is not installed. Install it, then run: certbot --nginx -d $HOST --redirect"
elif [ -d "/etc/letsencrypt/live/$HOST" ]; then
  echo "The HTTPS certificate for $HOST already exists."
elif ! getent hosts "$HOST" >/dev/null; then
  echo "DNS for $HOST does not resolve yet. When it does, run: certbot --nginx -d $HOST --redirect"
else
  extra=()
  ls /etc/letsencrypt/accounts/*/directory/* >/dev/null 2>&1 || extra=(--register-unsafely-without-email)
  certbot --nginx -d "$HOST" --non-interactive --agree-tos --redirect ${extra[@]+"${extra[@]}"}
fi

cat <<EOF

Next:
  1. Put the staging DATABASE_URL into $ENV_FILE   (sudo nano $ENV_FILE)
  2. Copy Dev's STUB test data into staging:        sudo $BASE/refresh-staging-db.sh
  3. Deploy by merging into main on GitHub, or by hand:
       sudo $BASE/deploy.sh staging <full commit sha>
EOF
