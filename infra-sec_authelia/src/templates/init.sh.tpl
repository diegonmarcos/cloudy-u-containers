#!/bin/sh
# Authelia init — minimal, declarative, no secret-shell-mangling.
#
# The engine produces dist/.secrets.d/<KEY> (mode 0600) and auto-mounts it
# at /run/secrets/ via _shared/engine.nix. The {{ secret "/run/secrets/X" }}
# template directive in configuration.yml reads each value at startup.
# No eval/printf/sed loop needed — every secret is already a file in the
# container at the canonical path before authelia starts.
#
# Two artefacts still need rendering at boot (multi-line, env-derived):
#   /tmp/users_database.yml    — user list with hashed password from $env
#   /tmp/jwks-overlay.yml      — wraps the PEM private key from /run/secrets/
set -e

echo "[init] Generating users database..."
cat > /tmp/users_database.yml <<USERDB
---
users:
  me@@BASE_DOMAIN@:
    displayname: "Diego"
    password: "$AUTHELIA_USER_DIEGO_HASH"
    email: me@@BASE_DOMAIN@
    groups:
      - admins
      - users
USERDB

echo "[init] Generating JWKS overlay..."
cat > /tmp/jwks-overlay.yml <<'JWKSEOF'
identity_providers:
  oidc:
    jwks:
      - key_id: main
        algorithm: RS256
        use: sig
        key: |
JWKSEOF
# Indent each line of the PEM by 14 spaces so it nests under `key: |`.
# Source: /run/secrets/AUTHELIA_OIDC_JWKS_KEY (engine-mounted, mode 0600).
awk '{ print "              " $0 }' /run/secrets/AUTHELIA_OIDC_JWKS_KEY >> /tmp/jwks-overlay.yml

# ── Declarative 2FA factors — re-asserted on every boot ────────────────
# Lost-DB tolerance: if /data/db.sqlite3 is wiped (volume reset), the user
# would otherwise lose all 2FA factors and need UI re-registration. We
# instead source factor seeds from sops secrets and re-import them
# idempotently here. Once init succeeds, the user can authenticate with
# their Aegis app (TOTP) immediately, no UI dance required.
#
# Source-of-truth: vault/aegis-export-plain-*.json → injected into
# bb-sec_authelia/src/secrets.yaml::AUTHELIA_USER_ME_TOTP_SECRET.
TOTP_SEED_FILE=/run/secrets/AUTHELIA_USER_ME_TOTP_SECRET
if [ -s "$TOTP_SEED_FILE" ]; then
  echo "[init] Converging TOTP factor for me@@BASE_DOMAIN@ to the declared (vault) seed..."
  # #1884 (owner order): the vault seed is the single source of truth and every start converges storage to it.
  #  - schema first: on a fresh storage volume (new host, #2124) the schema is version 0 and EVERY totp
  #    command fails ("storage schema outdated"), which is why the factor was lost; `migrate up` is idempotent.
  #  - idempotent: when storage already holds exactly the declared seed for this user nothing is written.
  #  - otherwise `totp import` (it replaces an existing configuration of the user, proved on the pinned
  #    authelia 4.39.15 in CI); there is NO `totp delete`, so a failed import can never destroy a factor.
  #  - the seed reaches the CLI BY FILE (never an argv); the argv path `generate --secret --force` is only
  #    the fallback when the file import did not verify. Every result is checked with `export uri`.
  #  - nothing secret is logged: only a fingerprint (first 8 hex of sha256 of the seed).
  # algorithm/digits/period match the Aegis export (SHA1/6/30 = RFC6238 default).
  TD=$(mktemp -d /dev/shm/totp.XXXXXX 2>/dev/null || mktemp -d)
  chmod 700 "$TD"
  authelia storage migrate up --config /config/configuration.yml >/dev/null 2>&1 \
    || echo "[init]   WARNING: storage migrate up failed (non-fatal)"
  SEED_B32=$(tr -d ' \t\r\n=' < "$TOTP_SEED_FILE" | tr 'a-z' 'A-Z')
  printf 'secret=%s&\n' "$SEED_B32" > "$TD/pat"
  totp_has_seed() {  # exactly the declared seed is stored for me@@BASE_DOMAIN@
    (cd "$TD" && authelia storage user totp export uri --config /config/configuration.yml 2>/dev/null) \
      | grep -F 'me@@BASE_DOMAIN@' | sed 's/$/\&/' | grep -qF -f "$TD/pat"
  }
  FP=$(printf '%s' "$SEED_B32" | sha256sum | cut -c1-8)
  if totp_has_seed; then
    echo "[init]   TOTP already converged (seed fingerprint $FP): nothing to do"
  else
    {
      printf 'totp_configurations:\n  - created_at: %s\n    username: me@@BASE_DOMAIN@\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf '    issuer: @BASE_DOMAIN@\n    algorithm: SHA1\n    digits: 6\n    period: 30\n    secret: '
      printf '%s' "$SEED_B32" | base64 | tr -d '\n'
      printf '\n'
    } > "$TD/import.yml"
    authelia storage user totp import "$TD/import.yml" --config /config/configuration.yml >/dev/null 2>&1 || true
    if totp_has_seed; then
      echo "[init]   TOTP imported OK (by file, verified, seed fingerprint $FP)"
    else
      # fallback: the pre-#1884(5) argument path (replaces in place, no delete), then verified again
      authelia storage user totp generate "me@@BASE_DOMAIN@" \
        --secret "$SEED_B32" \
        --algorithm SHA1 --digits 6 --period 30 \
        --force \
        --config /config/configuration.yml >/dev/null 2>&1 || true
      if totp_has_seed; then
        echo "[init]   WARNING: TOTP file import not verified; restored by the argument path (seed fingerprint $FP)"
      else
        echo "[init]   WARNING: TOTP could not be converged to the declared seed (non-fatal; storage left as it was)"
      fi
    fi
  fi
  rm -rf "$TD"
  unset SEED_B32 TD FP
fi

# #1886: authelia FATALs at boot when redis is not answering yet ("redis
# connection error: i/o timeout"), and with restart: "no" that exit was the
# outage (2026-11-24 00:30Z and 02:50Z). compose depends_on service_healthy
# covers a fresh `up`; this covers the rest (redis restarted, shed, or slow
# under load): a run that dies within START_WINDOW seconds is retried, with
# backoff, up to START_RETRIES times. A run that stayed up longer resets the
# count, so a later crash is retried too. SIGTERM/SIGINT are forwarded, so
# `docker stop` still stops authelia cleanly instead of being retried.
START_RETRIES=12
START_WINDOW=120
attempt=0
pid=""
trap 'if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null; wait "$pid"; fi; exit 143' TERM INT
while :; do
  attempt=$((attempt + 1))
  echo "[init] Starting Authelia (attempt $attempt/$START_RETRIES)..."
  started=$(date +%s)
  authelia \
    --config /config/configuration.yml \
    --config /tmp/jwks-overlay.yml \
    --config.experimental.filters template &
  pid=$!
  rc=0; wait "$pid" || rc=$?   # `|| rc=` keeps set -e from ending the loop on the first failure
  pid=""
  [ "$rc" -eq 0 ] && exit 0
  [ $(( $(date +%s) - started )) -ge "$START_WINDOW" ] && attempt=0
  if [ "$attempt" -ge "$START_RETRIES" ]; then
    echo "[init] Authelia exited $rc on $attempt consecutive early starts; giving up"
    exit "$rc"
  fi
  delay=$((attempt * 5)); [ "$delay" -gt 30 ] && delay=30
  echo "[init] Authelia exited $rc; retrying in ${delay}s (redis not ready yet?)"
  sleep "$delay"
done
