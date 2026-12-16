#!/usr/bin/env bash

# Create directory tree in persistent volume
mkdir -p /persist/.config /persist/.local/share /persist/.antigravity /persist/.agy /persist/.claude /persist/workspace /persist/git 2>/dev/null || true

# Symlink persistent paths into home
ln -sfn /persist/.config /root/.config 2>/dev/null || true
ln -sfn /persist/.local/share /root/.local/share 2>/dev/null || true
ln -sfn /persist/.antigravity /root/.antigravity 2>/dev/null || true
ln -sfn /persist/.agy /root/.agy 2>/dev/null || true
ln -sfn /persist/.claude /root/.claude 2>/dev/null || true
ln -sfn /persist/git /root/git 2>/dev/null || true

# Direct 1-to-1 sync mappings
ln -sfn /persist/workspace /root/shared-container 2>/dev/null || true
ln -sfn /persist/workspace /root/workspace 2>/dev/null || true

# Clone git repositories into persistent storage
cd /persist/git

if [ -d /seed_git/_git-repos-master ] && [ ! -d "/persist/git/_git-repos-master" ]; then
  cp -r /seed_git/_git-repos-master /persist/git/
fi

for REPO in cloud-infra ops-Tooling ml-MachineLearning; do
  if [ ! -d "/persist/git/$REPO" ]; then
    git clone "https://github.com/diegonmarcos/${REPO}.git" 2>/dev/null || true
  fi
done

# Save authorized email
touch /tmp/allowed_emails.txt
if [ -n "$ALLOWED_EMAIL" ]; then
  echo "$ALLOWED_EMAIL" > /tmp/allowed_emails.txt
fi

# Land user directly into the synced shared-container directory
cd /persist/workspace 2>/dev/null || cd /root

# Start web terminal
# #2128: on oci-apps the container is on the host network, so the ttyd port is a declared unique loopback port
# (TTYD_PORT, default 7681 as on Cloud Run) and oauth2-proxy binds the mesh address (HTTP_HOST, default 0.0.0.0).
TTYD_PORT_TO_USE="${TTYD_PORT:-7681}"
echo "Starting ttyd on 127.0.0.1:${TTYD_PORT_TO_USE}..."
ttyd -p "${TTYD_PORT_TO_USE}" -i 127.0.0.1 -I /usr/local/share/ttyd/index.html -W bash &

# OAuth2 proxy port: Cloud Run injects $PORT; on oci-apps it is the declared host port.
PORT_TO_USE="${PORT:-8080}"
HOST_TO_USE="${HTTP_HOST:-0.0.0.0}"
echo "Starting oauth2-proxy on ${HOST_TO_USE}:${PORT_TO_USE}..."
# REDIRECT_URL (optional): the public callback, e.g. https://<host>/oauth2/callback; it must be an authorised redirect URI
# of the Google OAuth client. Unset keeps oauth2-proxy deriving it from the request Host (the Cloud Run behaviour).
exec oauth2-proxy \
  ${REDIRECT_URL:+--redirect-url="${REDIRECT_URL}"} \
  --http-address="${HOST_TO_USE}:${PORT_TO_USE}" \
  --upstream="http://127.0.0.1:${TTYD_PORT_TO_USE}" \
  --provider="google" \
  --client-id="${OAUTH_CLIENT_ID}" \
  --client-secret="${OAUTH_CLIENT_SECRET}" \
  --cookie-secret="${COOKIE_SECRET}" \
  --cookie-secure=true \
  --cookie-expire="168h" \
  --authenticated-emails-file="/tmp/allowed_emails.txt" \
  --email-domain="*" \
  --proxy-websockets=true \
  --reverse-proxy=true
