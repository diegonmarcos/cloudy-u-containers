#!/bin/sh
# ── Stalwart v0.16 activation hook ─────────────────────────────────────
# Runs after compose-up. Idempotent.
#
# Per user in build.json#users:
#   0. Wait for admin API.
#   A. Create the Stalwart account itself if missing (create-only — see the
#      Step A block for why an existing account is never updated).
#   1. Discover JMAP accountId from /jmap/session.
#   2. Create mailbox hierarchy (4 parents + 10 leaves) declared in
#      mail-rules-general.json::folders + folders_ui. Skips existing.
#   3. Upload + activate dist/configs/default.sieve via JMAP Sieve API.
#
# Plus (admin scope):
#   D. Apply outbound MTA routes declared in build.json#mta_routes,
#      emitted as configs/mta-routes.json by the flake. Secrets pulled
#      from $SECRETS_DIR/<env-var-name>. No hardcoded data in this file.
#
# Domain creation is still owned by stalwart-cli apply (manual recovery-mode
# bootstrap), NOT this hook. Account creation used to be too — that is what
# left three declared users existing in maddy and nowhere else.
#
# Folder list and user/pass-env pairs are injected by the flake from
# mail-rules-general.json + build.json#users. They appear below inside
# single-quoted strings; NEVER reference the @VAR@ tokens in comments
# (engine substitutes everywhere — multi-line values break shell parsing).
set -e
BASE="https://@BIND_IP@:@APP_PORT@"
SECRETS_DIR="/opt/containers/stalwart/.secrets.d"
CONFIGS_DIR="/opt/containers/stalwart/configs"
SIEVE_FILE="$CONFIGS_DIR/default.sieve"
MTA_ROUTES_FILE="$CONFIGS_DIR/mta-routes.json"
APPLY_ROUTES_PY="$CONFIGS_DIR/apply-mta-routes.py"
APPLY_CERT_PY="$CONFIGS_DIR/apply-tls-cert.py"
LEDGER_FILE="$CONFIGS_DIR/delivery-ledger.json"
APPLY_LEDGER_PY="$CONFIGS_DIR/apply-delivery-ledger.py"
SECURITY_FILE="$CONFIGS_DIR/security.json"
APPLY_SECURITY_PY="$CONFIGS_DIR/apply-security.py"
EMAIL_FILE="$CONFIGS_DIR/email.json"
APPLY_EMAIL_PY="$CONFIGS_DIR/apply-email.py"
LISTENERS_FILE="$CONFIGS_DIR/proxy-listeners.json"
APPLY_LISTENERS_PY="$CONFIGS_DIR/apply-listeners.py"
TRACERS_FILE="$CONFIGS_DIR/tracers.json"
APPLY_TRACERS_PY="$CONFIGS_DIR/apply-tracers.py"
TLS_DIR="/opt/containers/maddy/tls"

# Admin identity sourced from build.json#users.admin (data-driven). The
# pre-v0.16 "admin:$ADMIN_PASSWORD" magic principal only exists in
# recovery_mode; post-bootstrap, JMAP requires a real principal — the
# user with role=admin (mkUserLines in flake.nix gates this on key=="admin").
ADMIN_EMAIL="@ADMIN_EMAIL@"
ADMIN_PW=$(cat "$SECRETS_DIR/@ADMIN_PASS_ENV@" 2>/dev/null || echo)
# Was `exit 0` — "no admin password, skipping" is not a benign condition, it
# means NOTHING in this hook can run, and exiting 0 reported that as a green
# ship. A skip must never be silent.
[ -z "$ADMIN_PW" ] && echo "[activate] ERROR: no @ADMIN_PASS_ENV@ in $SECRETS_DIR — cannot provision anything" >&2 && exit 1

# ── Per-item outcome accounting ───────────────────────────────────────
# Counts live in FILES, not shell variables: the folder loop below runs in a
# pipeline subshell (`printf ... | while read`), where an incremented variable
# is discarded on subshell exit — the classic way a loop "counts" failures and
# still reports none. Every per-item branch lands in exactly one tally, and the
# machine-readable SUMMARY at the bottom is what decides this hook's exit code.
TALLY_DIR=$(mktemp -d /tmp/.stalwart-activate-tally.XXXXXX)
trap 'rm -rf "$TALLY_DIR"' EXIT
tally()       { echo "$2" >> "$TALLY_DIR/$1"; }
tally_count() { _c=$(cat "$TALLY_DIR/$1" 2>/dev/null | wc -l | tr -d ' '); echo "${_c:-0}"; }

# Keep legacy $PW for any reader that still expects it (per-user sieve loop
# below uses its own $USER_PW, so this is only documentary).
PW="$ADMIN_PW"

# ── Admin path that never arrives as the bridge gateway (#1898) ─────────
# Everything that reaches Stalwart through a docker port mapping, this hook's
# own calls to the host bind included, arrives from the stalwart_default
# gateway (.1). On 2026-11-28 fail2ban had banned that gateway, so every call
# below died in the TLS handshake and the hook could not upsert the very
# AllowedIp entry that would lift the ban. So the admin channel goes through
# a throwaway TCP relay on the stalwart network instead: Stalwart then sees
# the relay's own bridge address, never the gateway. The relay only copies
# bytes (TLS stays end to end, no credentials pass into the container). The
# image is one the host already has; docker run pulls it if not. If the relay
# cannot start, BASE stays the host bind and the hook runs as before.
# This trap replaces the TALLY_DIR one above and keeps its cleanup.
RELAY_NAME="stalwart-activate-relay"
RELAY_PY='
import socket, threading
def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    try:
        b.shutdown(socket.SHUT_WR)
    except OSError:
        pass
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("0.0.0.0", 8443))
srv.listen(64)
while True:
    c, _ = srv.accept()
    try:
        u = socket.create_connection(("stalwart", 443), timeout=10)
        u.settimeout(None)
    except OSError:
        c.close()
        continue
    threading.Thread(target=pipe, args=(c, u), daemon=True).start()
    threading.Thread(target=pipe, args=(u, c), daemon=True).start()
'
trap 'rm -rf "$TALLY_DIR"; docker rm -f "$RELAY_NAME" >/dev/null 2>&1 || true' EXIT
STALWART_NET=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' stalwart 2>/dev/null | awk '{print $1}' || true)
RELAY_IMG=python:3.11-slim
for _img in python:3.11-slim python:3.12-slim python:3.13-slim python:3-alpine; do
  if docker image inspect "$_img" >/dev/null 2>&1; then RELAY_IMG="$_img"; break; fi
done
docker rm -f "$RELAY_NAME" >/dev/null 2>&1 || true
if [ -n "$STALWART_NET" ] && docker run -d --rm --name "$RELAY_NAME" --network "$STALWART_NET" \
     --memory 32m -p 127.0.0.1::8443 "$RELAY_IMG" python3 -c "$RELAY_PY" >/dev/null 2>&1; then
  _rport=$(docker port "$RELAY_NAME" 8443/tcp 2>/dev/null | head -1 | sed 's/.*://')
  if [ -n "$_rport" ]; then
    BASE="https://127.0.0.1:$_rport"
    echo "[activate] Admin channel via relay $RELAY_NAME ($RELAY_IMG on $STALWART_NET), not the bridge gateway"
  else
    echo "[activate] WARN: relay started but has no published port; using the host bind" >&2
  fi
else
  echo "[activate] WARN: relay on the stalwart network did not start (net=${STALWART_NET:-none}); using the host bind" >&2
fi

echo "[activate] Waiting for Stalwart JMAP on $BASE (probe: $ADMIN_EMAIL) ..."
_ready=0
for i in $(seq 1 60); do
  # Bounded: an unbounded curl against a TCP-open-but-unresponsive Stalwart
  # blocks forever, so the loop could stall on a single iteration.
  _code=$(curl -sk --connect-timeout 5 --max-time 15 -o /dev/null -w '%{http_code}' -u "$ADMIN_EMAIL:$ADMIN_PW" "$BASE/jmap/session" 2>/dev/null || echo 000)
  case "$_code" in
    2*) _ready=1; break ;;
    4*) echo "[activate] WARN: $ADMIN_EMAIL auth returned $_code — Stalwart up but admin principal not yet bootstrapped?" >&2
        _ready=2; break ;;
  esac
  # Heartbeat, NOT decoration. ssh_run_detached (cloud-ship-container-engine.sh)
  # polls the remote log's byte count and calls the whole post-hook dead after
  # 900s of no growth. A silent readiness wait therefore gets reported as
  # "FAIL (exit 124)" while the detached post-hook runs on and succeeds — a
  # false failure that cost an incident (stalwart, 2026-09-04). One line per
  # iteration keeps the log growing for as long as we are legitimately waiting.
  echo "[activate]   still waiting for JMAP ($i/60, last HTTP $_code)"
  sleep 2
done
if [ "$_ready" = 0 ]; then
  echo "[activate] ERROR: Stalwart JMAP never became ready (last HTTP $_code)" >&2
  exit 1
fi

# ── Step A: reconcile accounts (admin scope) ──────────────────────────
# Why this exists: the declared users used to provision maddy ONLY, so an
# address could be declared here, answer 250 at the MX, and still not exist
# in Stalwart's store — invisible until someone tried cloud-webmail, which
# authenticates against JMAP. Verified 2026-09-04: maddy had five accounts,
# Stalwart two. v0.16.5 has no REST management API (/api/principal is 404,
# x:Principal/get answers unknownMethod); accounts are ordinary registry
# objects reached with the urn:stalwart:jmap capability — the same channel
# Steps F and G already use.
#
# CREATE-ONLY, deliberately. An existing account is never updated:
#   * secrets are stored hashed, so "unchanged" is indistinguishable from
#     "rotated" — a blind update would silently reset the password on EVERY
#     ship, including any the owner changed in the webmail;
#   * roles are a lock: pushing User onto the one Admin account would lock
#     this very script out of the registry, recoverable only by another
#     recovery-mode bootstrap.
# Role drift on an existing account is therefore REPORTED, not corrected.
# Aliases are not reconciled (the only aliased account predates this hook).
# Must run before the per-user loop below, which authenticates as each user.
# Deferred failure: a missing account must turn the ship RED, but it must not
# skip the TLS cert / MTA route / throttle steps below, so the verdict is
# parked in a flag file and cashed in at the very end of this script.
ACCOUNTS_FLAG="$TALLY_DIR/accounts_failed"
if [ "$_ready" != 1 ]; then
  # Stalwart answered, but the admin principal did not authenticate. Every
  # admin-scoped step below is then a no-op — which used to pass as green.
  tally accounts_failed "admin auth $_code — account reconcile not attempted"
fi
if [ "$_ready" = 1 ]; then
  echo "[activate] Reconciling accounts from declared users (admin: $ADMIN_EMAIL)..."
  ACCOUNTS="@USERS_ACCOUNTS@" BASE_DOMAIN="@BASE_DOMAIN@" SECRETS_DIR="$SECRETS_DIR" \
  ACCOUNTS_FLAG="$ACCOUNTS_FLAG" \
  ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" BASE="$BASE" python3 - <<'PYEOF' \
    || { echo "[activate]   account reconcile crashed (rc $?)"; echo crashed >> "$ACCOUNTS_FLAG"; }
import os, ssl, json, base64
from urllib import request as ur, error as ue
BASE=os.environ["BASE"]
AUTH="Basic "+base64.b64encode(f'{os.environ["ADMIN_EMAIL"]}:{os.environ["ADMIN_PW"]}'.encode()).decode()
ctx=ssl._create_unverified_context()
def jmap(calls):
    body=json.dumps({"using":["urn:ietf:params:jmap:core","urn:stalwart:jmap"],"methodCalls":calls}).encode()
    req=ur.Request(BASE+"/jmap/",data=body,method="POST",
                   headers={"Content-Type":"application/json","Authorization":AUTH})
    try: return json.loads(ur.urlopen(req,context=ctx,timeout=20).read())
    except ue.HTTPError as e: return {"err":e.code,"body":e.read().decode(errors="replace")[:300]}
FLAG=os.environ["ACCOUNTS_FLAG"]
CREATED_TALLY=os.path.join(os.path.dirname(FLAG),"accounts_created")
# APPEND, never truncate: the shell counts the LINES of this file to size the
# failure, and a truncating write reported ten broken accounts as one.
def fail(msg):
    print("  [accounts] "+msg)
    with open(FLAG,"a") as f: f.write(msg+"\n")
try:
    req=ur.Request(BASE+"/jmap/session",headers={"Authorization":AUTH})
    s=json.loads(ur.urlopen(req,context=ctx,timeout=10).read())
except Exception as e:
    # Was "(non-fatal)" + SystemExit(0): no session means not one account was
    # reconciled, and reporting that as success is the whole bug.
    fail(f"session failed: {e}"); raise SystemExit(0)
acct=s.get("primaryAccounts",{}).get("urn:stalwart:jmap") or next(iter(s.get("accounts",{})),None)
r=jmap([["x:Account/get",{"accountId":acct,"ids":None},"0"]])
try: live={o.get("name"):o for o in r["methodResponses"][0][1].get("list",[])}
except Exception:
    fail(f"x:Account/get failed: {r}"); raise SystemExit(0)
# @type here is a VARIANT discriminator, not a table name — x:Action/set below
# sends "ReloadSettings", not "Action" — so for an account it is a principal
# kind and cannot be guessed. Guessing is what broke the 2026-09-04 ship: every
# create came back invalidPatch "Missing or invalid '@type' property in object",
# which also means validation stopped before the secret property was ever
# looked at. Copy the discriminator off an account that already exists instead,
# and print one live account's property names so the log settles the remaining
# schema (secrets vs password, alias field) without another round trip. Keys
# only, never values — an account object may carry a hash.
proto=next((o for o in live.values() if o.get("@type")),None)
ATYPE=(proto or {}).get("@type")
DOMAINID=(proto or {}).get("domainId")
print("  [accounts] live schema:",sorted(next(iter(live.values()),{}).keys()),"@type:",ATYPE,"domainId:",DOMAINID)
if (not ATYPE or not DOMAINID) and any(rec.split("|")[0] not in live for rec in os.environ["ACCOUNTS"].split()):
    fail("no @type/domainId on any existing account — cannot build a create payload"); raise SystemExit(0)
created=[]
for rec in os.environ["ACCOUNTS"].split():
    name,role,pass_env,_aliases=rec.split("|")
    cur=live.get(name)
    if cur is not None:
        have=(cur.get("roles") or {}).get("@type","User")
        if have!=role:
            print(f"  [accounts] {name}: present with roles={have}, declared {role} — left as is (create-only)")
        else:
            print(f"  [accounts] {name}: already present, no-op")
        continue
    try: pw=open(os.path.join(os.environ["SECRETS_DIR"],pass_env)).read().strip()
    except OSError: pw=""
    if not pw:
        fail(f"{name}: no password ({pass_env}) — cannot create"); continue
    # Payload verified against v0.16.5 on 2026-09-05. Three properties decide it:
    #   * emailAddress is SERVER-SET — sending it is rejected with invalidPatch
    #     "Cannot modify server set property". It is derived from name +
    #     domainId, so domainId is what has to be sent instead.
    #   * the secret lives in "credentials", a map keyed by slot index holding
    #     {"@type":"Password","secret":...}. Neither "secrets" nor "password"
    #     is a real property; both were accepted-looking guesses that failed.
    #   * the secret must be PLAINTEXT — Stalwart hashes it on write (it reads
    #     back masked as "****"). A pre-hashed $6$ crypt string is stored
    #     happily and then never authenticates, which is silent and worse.
    obj={"@type":ATYPE,"name":name,"domainId":DOMAINID,
         "roles":{"@type":role},
         "credentials":{"0":{"@type":"Password","secret":pw}}}
    rr=jmap([["x:Account/set",{"accountId":acct,"create":{"c":obj}},"0"]])
    res=(rr.get("methodResponses") or [[None,{}]])[0][1]
    if res.get("created"):
        created.append(name)
        print(f"  [accounts] {name}: CREATED (roles={role})"); continue
    fail(f"FAIL create {name}: {json.dumps(res.get('notCreated') or rr)}")
# A brand-new account is invisible to authentication until the negative email
# cache is dropped: v0.16.5 has no process_create invalidator (added upstream
# in 0.16.10), so any earlier lookup of the address — an SMTP RCPT TO, a probe
# login, a delivery attempt — pins a "no such account" entry for negativeTtl,
# one hour by default. The account exists, the password is right, and both
# IMAP and JMAP still answer AUTHENTICATIONFAILED. Flush it here so a freshly
# provisioned mailbox is usable the moment the ship reports green.
if created:
    with open(CREATED_TALLY,"a") as f: f.write("\n".join(created)+"\n")
    print("  [accounts] flushing negative caches for:", ", ".join(created))
    jmap([["x:Action/set",{"create":{"flush":{"@type":"InvalidateNegativeCaches"}}},"0"]])
PYEOF
fi

# Resolve a mailbox id by name from current Mailbox/get response (JSON in $1).
# Outputs the id (no quotes) or empty string.
mailbox_id_for() {
  printf '%s' "$1" | python3 -c "
import sys, json, re
data = sys.stdin.read()
name = '''$2'''
# Find the most-recent Mailbox/get 'list' array.
m = re.search(r'\"list\":\\s*(\\[.*?\\])\\s*,\\s*\"notFound\"', data, re.DOTALL)
if not m:
    sys.exit()
try:
    for box in json.loads(m.group(1)):
        if box.get('name') == name:
            print(box['id'])
            break
except Exception:
    pass
"
}

# ── Per-user setup ────────────────────────────────────────────────────
for PAIR in @USERS_LIST@; do
  U=${PAIR%%=*}
  PASS_ENV=${PAIR#*=}
  USER="$U@@BASE_DOMAIN@"
  USER_PW=$(cat "$SECRETS_DIR/$PASS_ENV" 2>/dev/null || echo)
  if [ -z "$USER_PW" ]; then
    echo "[activate]   $USER: ERROR no password ($PASS_ENV) — cannot provision" >&2
    tally users_failed "$USER: no password ($PASS_ENV)"
    continue
  fi

  echo "[activate] Setup $USER..."

  SESSION=$(curl -sk -u "$USER:$USER_PW" "$BASE/jmap/session" 2>/dev/null)
  ACCOUNT_ID=$(printf '%s' "$SESSION" | grep -o '"urn:ietf:params:jmap:mail":"[^"]*"' | head -1 | cut -d'"' -f4)
  if [ -z "$ACCOUNT_ID" ]; then
    # This exact line printed four times on 2026-09-04 and the ship was green.
    echo "[activate]   $USER: ERROR could not discover accountId (account missing or auth rejected)" >&2
    tally users_failed "$USER: no accountId from /jmap/session"
    continue
  fi
  tally users_ok "$USER"

  # ── Step B: create missing mailboxes ─────────────────────────────
  refresh_existing() {
    EXISTING=$(curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/" \
      -H "Content-Type: application/json" \
      -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:mail\"],\"methodCalls\":[[\"Mailbox/get\",{\"accountId\":\"$ACCOUNT_ID\",\"ids\":null,\"properties\":[\"id\",\"name\",\"parentId\"]},\"0\"]]}" 2>/dev/null)
  }
  refresh_existing

  printf '%s\n' '@FOLDERS_LINES@' | while IFS='|' read -r FNAME FPARENT; do
    [ -z "$FNAME" ] && continue

    # Skip if already exists.
    EXISTING_ID=$(mailbox_id_for "$EXISTING" "$FNAME")
    if [ -n "$EXISTING_ID" ]; then
      continue
    fi

    # Resolve parentId (null for top-level, otherwise lookup parent's id).
    PARENT_JSON="null"
    if [ -n "$FPARENT" ]; then
      PARENT_ID=$(mailbox_id_for "$EXISTING" "$FPARENT")
      if [ -z "$PARENT_ID" ]; then
        echo "[activate]   FAIL '$FNAME' — parent '$FPARENT' not yet created" >&2
        tally mailboxes_failed "$USER/$FNAME: parent '$FPARENT' missing"
        continue
      fi
      PARENT_JSON="\"$PARENT_ID\""
    fi

    RESP=$(curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/" \
      -H "Content-Type: application/json" \
      -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:mail\"],\"methodCalls\":[[\"Mailbox/set\",{\"accountId\":\"$ACCOUNT_ID\",\"create\":{\"new\":{\"name\":\"$FNAME\",\"parentId\":$PARENT_JSON}}},\"0\"]]}" 2>/dev/null)

    if printf '%s' "$RESP" | grep -q '"created":{[^}]*"id"'; then
      echo "[activate]   created mailbox '$FNAME'"
      tally mailboxes_created "$USER/$FNAME"
      refresh_existing
    else
      echo "[activate]   FAIL create '$FNAME': $(printf '%s' "$RESP" | head -c 200)" >&2
      tally mailboxes_failed "$USER/$FNAME: $(printf '%s' "$RESP" | head -c 120)"
    fi
  done

  # ── Step C: upload + activate sieve script ─────────────────────────
  if [ ! -f "$SIEVE_FILE" ]; then
    # The flake always emits default.sieve into configs/, so its absence means
    # the rsync did not land what the build produced — a deploy fault, not a
    # config choice.
    echo "[activate]   ERROR $SIEVE_FILE missing — sieve not applied for $USER" >&2
    tally sieve_failed "$USER: $SIEVE_FILE absent"
    continue
  fi

  SIEVE_ACCT=$(printf '%s' "$SESSION" | grep -o '"urn:ietf:params:jmap:sieve":"[^"]*"' | head -1 | cut -d'"' -f4)
  [ -z "$SIEVE_ACCT" ] && SIEVE_ACCT="$ACCOUNT_ID"

  UPLOAD_RESP=$(curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/upload/$SIEVE_ACCT/" \
    -H "Content-Type: application/sieve" --data-binary @"$SIEVE_FILE" 2>/dev/null)
  BLOB_ID=$(printf '%s' "$UPLOAD_RESP" | grep -o '"blobId":"[^"]*"' | head -1 | cut -d'"' -f4)
  if [ -z "$BLOB_ID" ]; then
    echo "[activate]   sieve blob upload failed: $UPLOAD_RESP" >&2
    tally sieve_failed "$USER: blob upload failed"
    continue
  fi

  JMAP_RESP=$(curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/" \
    -H "Content-Type: application/json" \
    -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:sieve\"],\"methodCalls\":[[\"SieveScript/set\",{\"accountId\":\"$SIEVE_ACCT\",\"create\":{\"default\":{\"name\":\"default\",\"blobId\":\"$BLOB_ID\"}},\"onSuccessActivateScript\":\"#default\"},\"0\"]]}" 2>/dev/null)

  if printf '%s' "$JMAP_RESP" | grep -q '"created":{[^}]*"id"'; then
    echo "[activate]   sieve created + activated for $USER"
    tally sieve_ok "$USER"
  else
    LIST=$(curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/" \
      -H "Content-Type: application/json" \
      -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:sieve\"],\"methodCalls\":[[\"SieveScript/get\",{\"accountId\":\"$SIEVE_ACCT\"},\"0\"]]}" 2>/dev/null)
    SID=$(printf '%s' "$LIST" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
    if [ -n "$SID" ]; then
      curl -sk -u "$USER:$USER_PW" -X POST "$BASE/jmap/" \
        -H "Content-Type: application/json" \
        -d "{\"using\":[\"urn:ietf:params:jmap:core\",\"urn:ietf:params:jmap:sieve\"],\"methodCalls\":[[\"SieveScript/set\",{\"accountId\":\"$SIEVE_ACCT\",\"update\":{\"$SID\":{\"blobId\":\"$BLOB_ID\"}},\"onSuccessActivateScript\":\"$SID\"},\"0\"]]}" >/dev/null 2>&1
      echo "[activate]   sieve updated + activated for $USER"
      tally sieve_ok "$USER"
    else
      echo "[activate]   sieve create+update both failed: $JMAP_RESP" >&2
      tally sieve_failed "$USER: create+update both failed"
    fi
  fi
done

# ── Step D: outbound MTA routes (admin scope) ──────────────────────────
# Orchestration only. All data + JMAP logic lives in:
#   $MTA_ROUTES_FILE   — data, emitted from build.json#mta_routes by flake
#   $APPLY_ROUTES_PY   — engine, applies the data via JMAP
# Empty file or empty array = no-op (handled by the python helper).
if [ -s "$MTA_ROUTES_FILE" ] && [ -x "$APPLY_ROUTES_PY" -o -f "$APPLY_ROUTES_PY" ]; then
  echo "[activate] Applying MTA routes from $MTA_ROUTES_FILE (admin: $ADMIN_EMAIL)..."
  if python3 "$APPLY_ROUTES_PY" "$MTA_ROUTES_FILE" "$BASE" "$ADMIN_EMAIL:$ADMIN_PW" "$SECRETS_DIR"; then
    :
  else
    echo "[activate]   apply-mta-routes.py exit $?"
  fi
fi

# ── Step E: TLS certificate (admin scope) ──────────────────────────────
# Upsert the LE wildcard cert as a JMAP Certificate object so Stalwart
# serves the real cert instead of the rcgen self-signed one. Idempotent.
# After storing, restart the container so Stalwart reloads the TLS cert
# from the JMAP store at startup (ReloadSettings does not reload TLS).
if [ -f "$TLS_DIR/fullchain.pem" ] && [ -f "$TLS_DIR/privkey.pem" ]; then
  echo "[activate] Applying TLS certificate from $TLS_DIR..."
  CERT_APPLIED=0
  if python3 "$APPLY_CERT_PY" "$BASE" "$ADMIN_EMAIL:$ADMIN_PW" \
       "$TLS_DIR/fullchain.pem" "$TLS_DIR/privkey.pem"; then
    CERT_APPLIED=1
  else
    echo "[activate]   apply-tls-cert.py exited $? (non-fatal)"
  fi

  if [ "$CERT_APPLIED" = 1 ]; then
    echo "[activate] Restarting stalwart to reload TLS cert from JMAP store..."
    docker restart stalwart 2>/dev/null || true
    # Wait for JMAP to come back before exit
    for i in $(seq 1 30); do
      _c=$(curl -sk --connect-timeout 5 --max-time 15 -o /dev/null -w '%{http_code}' -u "$ADMIN_EMAIL:$ADMIN_PW" "$BASE/jmap/session" 2>/dev/null || echo 000)
      case "$_c" in 2*) echo "[activate]   stalwart ready (HTTP $_c)"; break ;; esac
      echo "[activate]   waiting for stalwart to come back ($i/30, last HTTP $_c)"
      sleep 2
    done
  fi
else
  echo "[activate]   TLS cert not yet on disk ($TLS_DIR) — skipping"
fi

# ── Step F: allowed-ip / fail2ban bypass (admin scope) ─────────────────
# Trust the WG mesh + docker bridge so Stalwart's fail2ban / auth rate-limit
# never bans internal clients (bursts of a few auths otherwise trip a
# per-account ban that clears only after ~1min of quiet). In v0.16.5 the old
# config.toml `server.allowed-ip` is DEAD — config.toml is not loaded (the
# JSON --config is only a data-store pointer; all settings live in the RocksDB
# registry). So we upsert AllowedIp registry objects via the same JMAP admin
# channel used for MTA routes. Idempotent: only creates CIDRs not already
# present. CIDR list is declared in build.json#allowed_ips.
ALLOWED_IPS="@ALLOWED_IPS@"
if [ -n "$ALLOWED_IPS" ]; then
  echo "[activate] Ensuring allowed-ip entries: $ALLOWED_IPS"
  ALLOWED_IPS="$ALLOWED_IPS" ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" BASE="$BASE" python3 - <<'PYEOF'
import os, ssl, json, base64, urllib.request as ur, urllib.error as ue
BASE=os.environ["BASE"]
AUTH="Basic "+base64.b64encode(f'{os.environ["ADMIN_EMAIL"]}:{os.environ["ADMIN_PW"]}'.encode()).decode()
ctx=ssl._create_unverified_context()
def jmap(calls):
    body=json.dumps({"using":["urn:ietf:params:jmap:core","urn:stalwart:jmap"],"methodCalls":calls}).encode()
    req=ur.Request(BASE+"/jmap/",data=body,method="POST",
                   headers={"Content-Type":"application/json","Authorization":AUTH})
    try: return json.loads(ur.urlopen(req,context=ctx,timeout=20).read())
    except ue.HTTPError as e: return {"err":e.code,"body":e.read().decode(errors="replace")[:300]}
try:
    req=ur.Request(BASE+"/jmap/session",headers={"Authorization":AUTH})
    s=json.loads(ur.urlopen(req,context=ctx,timeout=10).read())
except Exception as e:
    print("  [allowed-ip] session failed (non-fatal):",e); raise SystemExit(0)
acct=s.get("primaryAccounts",{}).get("urn:stalwart:jmap") or next(iter(s.get("accounts",{})),None)
import ipaddress
def net(a):
    try: return ipaddress.ip_network(str(a).strip(),strict=False)
    except ValueError: return None
declared=[c for c in os.environ["ALLOWED_IPS"].split()]
nets=[n for n in (net(c) for c in declared) if n is not None]
changed=False
allowed_created=False
# (a) AllowedIp upsert: one object per declared CIDR, matched by network
#     (Stalwart may normalise the address string).
r=jmap([["x:AllowedIp/get",{"accountId":acct,"ids":None},"0"]])
try: existing={net(o.get("address")) for o in r["methodResponses"][0][1].get("list",[])}
except Exception: existing=set()
for cidr in declared:
    if net(cidr) in existing:
        print(f"  [allowed-ip] {cidr} already present"); continue
    rr=jmap([["x:AllowedIp/set",{"accountId":acct,"create":{"c":{
        "address":cidr,"reason":"WG mesh + docker bridge trusted (declarative)"}}},"0"]])
    ok='created' in json.dumps(rr); changed=changed or ok; allowed_created=allowed_created or ok
    print(f"  [allowed-ip] {cidr} -> {'created' if ok else rr}")
# #2027: the allowed list is part of the settings snapshot; a new AllowedIp
#     only takes effect after the ReloadSettings action or a restart (Stalwart
#     docs, Auto-ban > Clients behind a proxy). Without it a freshly trusted
#     CIDR stays bannable until the next container restart.
if allowed_created:
    rr=jmap([["x:Action/set",{"accountId":acct,"create":{"s":{"@type":"ReloadSettings"}}},"0"]])
    print(f"  [allowed-ip] ReloadSettings -> {'ok' if 'created' in json.dumps(rr) else str(rr)[:200]}")
# (b) BlockedIp sweep (#1898): an auto-ban recorded before the CIDR was
#     trusted outlives the AllowedIp entry, so destroy every BlockedIp whose
#     address lies inside a declared CIDR. Only the removed IPs are printed.
#     Object names per stalwart v0.16.5 crates/registry/src/schema/structs.rs
#     (BlockedIp.address: IpAddrOrMask) and the ReloadBlockedIps Action.
r=jmap([["x:BlockedIp/get",{"accountId":acct,"ids":None},"0"]])
try: blocked=r["methodResponses"][0][1].get("list",[])
except Exception:
    blocked=[]; print("  [blocked-ip] list failed (non-fatal):",str(r)[:200])
doomed={}
for o in blocked:
    b=net(o.get("address"))
    if b is not None and o.get("id") and any(b.version==n.version and b.subnet_of(n) for n in nets):
        doomed[o["id"]]=str(o.get("address"))
if doomed:
    rr=jmap([["x:BlockedIp/set",{"accountId":acct,"destroy":list(doomed)},"0"]])
    try: gone=set(rr["methodResponses"][0][1].get("destroyed") or [])
    except Exception: gone=set()
    for i,a in doomed.items():
        print(f"  [blocked-ip] {a} -> {'removed' if i in gone else 'NOT removed'}")
    changed=changed or bool(gone)
else:
    print(f"  [blocked-ip] none inside the allowed CIDRs ({len(blocked)} blocked in total)")
if changed:
    rr=jmap([["x:Action/set",{"accountId":acct,"create":{"a":{"@type":"ReloadBlockedIps"}}},"0"]])
    print(f"  [blocked-ip] ReloadBlockedIps -> {'ok' if 'created' in json.dumps(rr) else str(rr)[:200]}")
PYEOF
fi

# ── Step F2: declared auto-ban settings (#2027, admin scope) ────────────
# Data: $SECURITY_FILE (build.json#security via the flake). Engine:
# $APPLY_SECURITY_PY writes only the declared x:Security keys, then
# ReloadSettings. scanBanRate null: the port-scan ban counted against the
# bridge gateway every proxied client shares, and AllowedIp (Step F) does not
# exempt it in v0.16.5, so nine bad IMAP connections took all of mail down on
# 2026-12-02. Credentials go through the environment, never argv. A failure is
# reported (tally security_failed, SUMMARY line) and does not turn the ship red
# on its own: mail flows either way until the next scan burst.
if [ -s "$SECURITY_FILE" ] && [ -f "$APPLY_SECURITY_PY" ]; then
  echo "[activate] Ensuring declared auto-ban settings (x:Security)..."
  SECURITY_OUT=$(ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" python3 "$APPLY_SECURITY_PY" "$SECURITY_FILE" "$BASE" 2>&1) || tally security_failed "apply-security.py rc=$?"
  printf '%s\n' "$SECURITY_OUT"
fi

# ── Step F2b: declared mailbox limit (#2180, admin scope) ───────────────
# Data: $EMAIL_FILE (build.json#email). Engine: $APPLY_EMAIL_PY writes only the declared
# x:Email keys (maxMailboxes 1000: the sorter's sender tags passed the default 250).
# A failure is reported (tally email_failed, SUMMARY line); mail flows either way.
if [ -s "$EMAIL_FILE" ] && [ -f "$APPLY_EMAIL_PY" ]; then
  echo "[activate] Ensuring declared mailbox limit (x:Email)..."
  EMAIL_OUT=$(ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" python3 "$APPLY_EMAIL_PY" "$EMAIL_FILE" "$BASE" 2>&1) || tally email_failed "apply-email.py rc=$?"
  printf '%s\n' "$EMAIL_OUT"
fi

# ── Step F3: PROXY-protocol listeners (#2027, admin scope) ──────────────
# Data: $LISTENERS_FILE (build.json#proxy_listeners via the flake). Engine:
# $APPLY_LISTENERS_PY reconciles the declared x:NetworkListener objects by
# name (the standard listeners are never touched). These are the only
# listeners that trust the bridge gateway as a PROXY sender, so the hub's
# layer4 imap./smtps. routes hand Stalwart the real client address. Listeners
# bind at start-up: a created/changed one needs one restart, done here, then
# a wait for the admin API. A failure is reported (tally listeners_failed,
# SUMMARY line) and does not turn the ship red: the standard listeners serve
# mail either way.
if [ -s "$LISTENERS_FILE" ] && [ -f "$APPLY_LISTENERS_PY" ]; then
  echo "[activate] Ensuring PROXY-protocol listeners (x:NetworkListener)..."
  LISTENERS_OUT=$(ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" python3 "$APPLY_LISTENERS_PY" "$LISTENERS_FILE" "$BASE" 2>&1) || tally listeners_failed "apply-listeners.py rc=$?"
  printf '%s\n' "$LISTENERS_OUT"
  if printf '%s' "$LISTENERS_OUT" | grep -q 'RESULT restart=1'; then
    echo "[activate]   listener created/changed — restarting stalwart so it binds"
    docker restart stalwart >/dev/null 2>&1 || tally listeners_failed "docker restart stalwart failed"
    _i=0
    until curl -sk -o /dev/null -m 5 "$BASE/jmap/session" 2>/dev/null || [ "$_i" -ge 30 ]; do _i=$((_i+1)); sleep 2; done
    echo "[activate]   stalwart back after restart (waited $((_i*2))s)"
  fi
fi

# ── Step G: inbound throttle cap raise (admin scope) ────────────────────
# Stalwart ships two MtaInboundThrottle defaults: a per-remote-IP throttle
# (5/sec — a sane runaway backstop, left untouched) and a per-(senderDomain,
# rcpt) throttle (25/hour by default). This instance's ONLY inbound SMTP
# peer is maddy on 10.0.0.3:2025 over the WireGuard mesh — nothing reaches
# it from the public internet — and maddy (plus Cloudflare Email Routing
# upstream of it) already performs DKIM/SPF/DMARC/dnsbl checks. So the
# sender-domain throttle here is redundant anti-abuse policy applied to an
# already-vetted internal relay, and it was actively harmful: a single busy
# sender domain (observed: wg-gesucht.de) blows through 25/hour and every
# subsequent message that hour gets `452 4.4.5 Rate limit exceeded` —
# legitimate mail silently rejected (and, before maddy grew a durable
# queue, actually lost). We raise the cap to 500/hour rather than removing
# the throttle outright, keeping a (much wider) backstop in place. As with
# Step F, config.toml is not loaded at runtime in v0.16 — this must go
# through the JMAP registry. The object is looked up by its `key` shape
# (senderDomain+rcpt), never by hardcoded id — ids are per-install.
echo "[activate] Ensuring sender-domain inbound throttle cap >= 500/hour..."
ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" BASE="$BASE" python3 - <<'PYEOF'
import os, ssl, json, base64
from urllib import request as ur, error as ue
BASE=os.environ["BASE"]
AUTH="Basic "+base64.b64encode(f'{os.environ["ADMIN_EMAIL"]}:{os.environ["ADMIN_PW"]}'.encode()).decode()
ctx=ssl._create_unverified_context()
def jmap(calls):
    body=json.dumps({"using":["urn:ietf:params:jmap:core","urn:stalwart:jmap"],"methodCalls":calls}).encode()
    req=ur.Request(BASE+"/jmap/",data=body,method="POST",
                   headers={"Content-Type":"application/json","Authorization":AUTH})
    try: return json.loads(ur.urlopen(req,context=ctx,timeout=20).read())
    except ue.HTTPError as e: return {"err":e.code,"body":e.read().decode(errors="replace")[:300]}
try:
    req=ur.Request(BASE+"/jmap/session",headers={"Authorization":AUTH})
    s=json.loads(ur.urlopen(req,context=ctx,timeout=10).read())
except Exception as e:
    print("  [throttle] session failed (non-fatal):",e); raise SystemExit(0)
acct=s.get("primaryAccounts",{}).get("urn:stalwart:jmap") or next(iter(s.get("accounts",{})),None)

r=jmap([["x:MtaInboundThrottle/get",{"accountId":acct,"ids":None},"0"]])
try: objs=r["methodResponses"][0][1].get("list",[])
except Exception: objs=[]

# Match by key shape first (senderDomain + rcpt); description is a fallback
# only, since it's free text and could change across Stalwart versions.
target=None
for o in objs:
    key=o.get("key") or {}
    if key.get("senderDomain") and key.get("rcpt"):
        target=o; break
if target is None:
    for o in objs:
        d=(o.get("description") or "").lower()
        if "sender" in d and "recipient throttle" in d:
            target=o; break
if target is None:
    print("  [throttle] WARN: no sender-domain->rcpt MtaInboundThrottle object found — leaving throttles untouched")
    raise SystemExit(0)

tid=target["id"]
TARGET_COUNT, TARGET_PERIOD = 500, 3600000
cur=target.get("rate") or {}
if cur.get("count")==TARGET_COUNT and cur.get("period")==TARGET_PERIOD:
    print(f"  [throttle] {tid} already at {TARGET_COUNT}/{TARGET_PERIOD}ms, no-op")
    raise SystemExit(0)

rr=jmap([["x:MtaInboundThrottle/set",
    {"accountId":acct,"update":{tid:{"rate":{"count":TARGET_COUNT,"period":TARGET_PERIOD}}}},"0"]])
u=(rr.get("methodResponses") or [[None,{}]])[0][1]
if u.get("updated"):
    print(f"  [throttle] {tid}: rate -> {TARGET_COUNT}/hour")
else:
    print(f"  [throttle] FAIL update {tid}: {u.get('notUpdated') or rr}")
    raise SystemExit(0)

# Same reload dance as Step D — otherwise the live SMTP queue keeps using
# the throttle snapshot loaded at container startup.
for variant in ("ReloadSettings", "InvalidateCaches"):
    rr=jmap([["x:Action/set",{"accountId":acct,"create":{"a":{"@type":variant}}},"0"]])
    c=(rr.get("methodResponses") or [[None,{}]])[0][1]
    if c.get("created"):
        print(f"  [throttle] {variant}: dispatched")
    else:
        print(f"  [throttle] WARN {variant} not dispatched: {c.get('notCreated') or rr}")
PYEOF

# ── Step H: log tracer -> stdout (admin scope) ──────────────────────────
# The registry shipped a `Log` (file) tracer pointing at /var/log/stalwart —
# a directory that does not exist in the container and is not mounted, so
# Stalwart wrote NO logs at all (`docker logs stalwart` empty; found
# 2026-10-13). Like Steps F/G, config.toml's [tracer.log] type="stdout" is
# dead in v0.16 — tracers live in the RocksDB registry. Declared state:
# exactly one enabled Stdout tracer at level info; any file (`Log`) tracer is
# destroyed. stdout lands in docker's json-file driver, which the compose
# already rotates (7 x 10m) — no unbounded log dir inside the data volume.
# Tracers are built at startup, so a change here takes effect on the next
# container (re)start, which every compose-up ship performs anyway.
echo "[activate] Ensuring Stalwart log tracer writes to stdout..."
ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" BASE="$BASE" python3 - <<'PYEOF'
import os, ssl, json, base64
from urllib import request as ur, error as ue
BASE=os.environ["BASE"]
AUTH="Basic "+base64.b64encode(f'{os.environ["ADMIN_EMAIL"]}:{os.environ["ADMIN_PW"]}'.encode()).decode()
ctx=ssl._create_unverified_context()
def jmap(calls):
    body=json.dumps({"using":["urn:ietf:params:jmap:core","urn:stalwart:jmap"],"methodCalls":calls}).encode()
    req=ur.Request(BASE+"/jmap/",data=body,method="POST",
                   headers={"Content-Type":"application/json","Authorization":AUTH})
    try: return json.loads(ur.urlopen(req,context=ctx,timeout=20).read())
    except ue.HTTPError as e: return {"err":e.code,"body":e.read().decode(errors="replace")[:300]}
try:
    req=ur.Request(BASE+"/jmap/session",headers={"Authorization":AUTH})
    s=json.loads(ur.urlopen(req,context=ctx,timeout=10).read())
except Exception as e:
    print("  [tracer] session failed (non-fatal):",e); raise SystemExit(0)
acct=s.get("primaryAccounts",{}).get("urn:stalwart:jmap") or next(iter(s.get("accounts",{})),None)
r=jmap([["x:Tracer/get",{"accountId":acct,"ids":None},"0"]])
try: objs=r["methodResponses"][0][1]["list"]
except Exception:
    print(f"  [tracer] WARN: x:Tracer/get failed, leaving tracers untouched: {r}"); raise SystemExit(0)
stdout=[o for o in objs if o.get("@type")=="Stdout" and o.get("enable")]
files=[o["id"] for o in objs if o.get("@type")=="Log"]
changed=False
if not stdout:
    rr=jmap([["x:Tracer/set",{"accountId":acct,"create":{"t":{
        "@type":"Stdout","level":"info","ansi":False,"multiline":False,
        "enable":True,"lossy":False,"events":{},"eventsPolicy":"exclude"}}},"0"]])
    c=(rr.get("methodResponses") or [[None,{}]])[0][1]
    if not c.get("created"):
        print(f"  [tracer] FAIL create Stdout tracer: {c.get('notCreated') or rr}"); raise SystemExit(0)
    print("  [tracer] created Stdout tracer"); changed=True
else:
    print(f"  [tracer] Stdout tracer present ({stdout[0]['id']})")
if files:
    rr=jmap([["x:Tracer/set",{"accountId":acct,"destroy":files},"0"]])
    d=(rr.get("methodResponses") or [[None,{}]])[0][1]
    print(f"  [tracer] destroyed file tracer(s) {d.get('destroyed')} {d.get('notDestroyed') or ''}"); changed=True
if changed:
    jmap([["x:Action/set",{"accountId":acct,"create":{"a":{"@type":"ReloadSettings"}}},"0"]])
    print("  [tracer] changed — takes effect on the next stalwart container restart")
PYEOF

# ── Step H2: declared session tracer (#2027, admin scope) ───────────────
# Data: $TRACERS_FILE (build.json#tracers via the flake). Engine:
# $APPLY_TRACERS_PY reconciles one extra Stdout tracer that logs the declared
# session events (eventsPolicy include) next to the info tracer above, so a
# real client address and a scan-ban become visible. Tracers are built at
# start-up: a created/changed one needs one restart, done here. A failure is
# reported (tally tracers_failed) and does not turn the ship red.
if [ -s "$TRACERS_FILE" ] && [ -f "$APPLY_TRACERS_PY" ]; then
  echo "[activate] Ensuring declared session tracer (x:Tracer)..."
  TRACERS_OUT=$(ADMIN_EMAIL="$ADMIN_EMAIL" ADMIN_PW="$ADMIN_PW" python3 "$APPLY_TRACERS_PY" "$TRACERS_FILE" "$BASE" 2>&1) || tally tracers_failed "apply-tracers.py rc=$?"
  printf '%s\n' "$TRACERS_OUT"
  if printf '%s' "$TRACERS_OUT" | grep -q 'RESULT restart=1'; then
    echo "[activate]   session tracer created/changed — restarting stalwart so it takes effect"
    docker restart stalwart >/dev/null 2>&1 || tally tracers_failed "docker restart stalwart failed"
    _i=0
    until curl -sk -o /dev/null -m 5 "$BASE/jmap/session" 2>/dev/null || [ "$_i" -ge 30 ]; do _i=$((_i+1)); sleep 2; done
    echo "[activate]   stalwart back after restart (waited $((_i*2))s)"
  fi
fi

# ── Step I: delivery-status ledger (#1802, admin scope) ─────────────────
# Data: $LEDGER_FILE (build.json#delivery_ledger via the flake). Engine:
# $APPLY_LEDGER_PY upserts one WebHook + one MtaHook matched by url. A failure
# here is reported (tally ledger_failed) but is NOT a provisioning failure:
# mail flows identically with or without the ledger, so it never turns the
# ship red on its own. Telemetry subscribers are built at process start, so a
# NEW or re-evented WebHook needs one stalwart restart — done here, only then,
# and followed by a wait for the admin API so the ship's health check sees a
# live server.
if [ -s "$LEDGER_FILE" ] && [ -f "$APPLY_LEDGER_PY" ]; then
  echo "[activate] Ensuring delivery-status ledger hooks (WebHook + MtaHook)..."
  LEDGER_OUT=$(python3 "$APPLY_LEDGER_PY" "$LEDGER_FILE" "$BASE" "$ADMIN_EMAIL:$ADMIN_PW" 2>&1) || tally ledger_failed "apply-delivery-ledger.py rc=$?"
  printf '%s\n' "$LEDGER_OUT"
  if printf '%s' "$LEDGER_OUT" | grep -q 'RESULT .*restart=1'; then
    echo "[activate]   webhook created/changed — restarting stalwart so the telemetry subscriber starts"
    docker restart stalwart >/dev/null 2>&1 || tally ledger_failed "docker restart stalwart failed"
    _i=0
    until curl -sk -o /dev/null -m 5 "$BASE/jmap/session" 2>/dev/null || [ "$_i" -ge 30 ]; do _i=$((_i+1)); sleep 2; done
    echo "[activate]   stalwart back after restart (waited $((_i*2))s)"
  fi
fi

echo "[activate] Done — folders + sieve + mta routes + tls cert + allowed-ip + auto-ban settings + throttle cap + log tracer + delivery ledger ensured"

# ── Verdict, cashed in LAST so every step above still ran ─────────────
# One machine-readable line, then the exit code. The ship engine propagates
# this hook's rc (ssh_run_detached returns the remote rc, and the engine runs
# under set -e), so any per-item failure now turns the deploy RED. That is the
# opposite of the 2026-09-04 ship, which printed four "skipping" lines and
# reported success while four declared accounts did not exist.
ACCOUNTS_CREATED=$(tally_count accounts_created)
ACCOUNTS_FAILED=$(tally_count accounts_failed)
USERS_OK=$(tally_count users_ok)
USERS_FAILED=$(tally_count users_failed)
MAILBOXES_CREATED=$(tally_count mailboxes_created)
MAILBOXES_FAILED=$(tally_count mailboxes_failed)
SIEVE_OK=$(tally_count sieve_ok)
SIEVE_FAILED=$(tally_count sieve_failed)
LEDGER_FAILED=$(tally_count ledger_failed)
SECURITY_FAILED=$(tally_count security_failed)
EMAIL_FAILED=$(tally_count email_failed)
LISTENERS_FAILED=$(tally_count listeners_failed)
TRACERS_FAILED=$(tally_count tracers_failed)
echo "[activate] SUMMARY revision=${SHIP_REVISION:-unknown} ledger_failed=$LEDGER_FAILED security_failed=$SECURITY_FAILED email_failed=$EMAIL_FAILED listeners_failed=$LISTENERS_FAILED tracers_failed=$TRACERS_FAILED accounts_created=$ACCOUNTS_CREATED accounts_failed=$ACCOUNTS_FAILED users_ok=$USERS_OK users_failed=$USERS_FAILED mailboxes_created=$MAILBOXES_CREATED mailboxes_failed=$MAILBOXES_FAILED sieve_ok=$SIEVE_OK sieve_failed=$SIEVE_FAILED"

TOTAL_FAILED=$((ACCOUNTS_FAILED + USERS_FAILED + MAILBOXES_FAILED + SIEVE_FAILED))
if [ "$TOTAL_FAILED" -gt 0 ]; then
    echo "[activate] FAILED: $TOTAL_FAILED provisioning item(s) did not complete:" >&2
    for _t in accounts_failed users_failed mailboxes_failed sieve_failed; do
        [ -f "$TALLY_DIR/$_t" ] && sed "s/^/[activate]   $_t: /" "$TALLY_DIR/$_t" >&2 || true
    done
    exit 1
fi
if [ "$USERS_OK" = 0 ]; then
    echo "[activate] FAILED: not one declared user was provisioned — the hook ran but did nothing" >&2
    exit 1
fi
