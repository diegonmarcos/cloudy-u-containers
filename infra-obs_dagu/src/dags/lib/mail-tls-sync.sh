#!/bin/sh
# #2331 keeps the two mail servers on the one certificate and watches what they serve. Run by ops_maddy-tls-sync.
#
# Source: maddy's own files on oci-mail. acme.sh there (DNS-01) issues and renews them, so maddy needs no copy.
# Targets: the files on oci-apps (stalwart's activate.sh applies them on every deploy) and stalwart's certificate
# store, which is what stalwart serves. Both are touched only when their SHA-256 fingerprint differs from the source.
# Reload, never restart:
#   maddy    tls.loader.file re-reads its files every minute; SIGUSR2 (its reload signal) if it still serves the old one
#   stalwart JMAP x:Action/set ReloadTlsCertificates
# A new certificate that stalwart does not serve is rolled back to the previous pair. Exit 1 on any failure (the base
# handler raises the one alert); a served certificate near expiry raises the one mail_cert_expiry alert.
# Guard: src/dags/test_ops_maddy-tls-sync.py.
set -u

: "${SRC_HOST:?}" "${SRC_DIR:?}" "${DST_HOST:?}" "${DST_DIR:?}" "${MADDY_ENDPOINTS:?}" "${STALWART_ENDPOINTS:?}"
: "${STALWART_URL:?}" "${STALWART_USER:?}" "${CERT_DOMAIN:?}" "${SERVER_NAME:?}" "${RSYNC_SSH:?}" "${ALERT_LIB:?}"
MADDY_WAIT="${MADDY_WAIT:-150}"
STALWART_WAIT="${STALWART_WAIT:-60}"
POLL="${POLL:-10}"
ALERT_DAYS="${ALERT_DAYS:-21}"
MIN_DAYS="${MIN_DAYS:-30}"
. "$ALERT_LIB"

umask 077
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
PROBLEMS=""
problem() { echo "FAIL: $*"; PROBLEMS="$PROBLEMS$*; "; }
remote() { _h="$1"; shift; $RSYNC_SSH "$_h" "$@"; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2; }
not_after() { openssl x509 -in "$1" -noout -enddate -dateopt iso_8601 2>/dev/null | cut -d= -f2; }
valid_for() { openssl x509 -in "$1" -noout -checkend $(($2 * 86400)) >/dev/null 2>&1; }

# served <host:port[/starttls]> <out.pem>: the leaf certificate that port presents now
served() {
  _hp="${1%%/*}"; _st=""
  case "$1" in */*) _st="-starttls ${1#*/}" ;; esac
  rm -f "$2"
  echo | timeout 20 openssl s_client -servername "$SERVER_NAME" -connect "$_hp" $_st 2>/dev/null \
    | openssl x509 -out "$2" 2>/dev/null
  [ -s "$2" ]
}

# serves <fingerprint> <endpoints>: every endpoint presents it
serves() {
  _want="$1"; shift
  for _e in $*; do
    served "$_e" "$T/probe.pem" || return 1
    [ "$(fp "$T/probe.pem")" = "$_want" ] || return 1
  done
}

wait_serves() {  # seconds fingerprint endpoints
  _left="$1"; shift
  while :; do
    serves "$@" && return 0
    [ "$_left" -gt 0 ] || return 1
    sleep "$POLL"
    _left=$((_left - POLL))
  done
}

# ── stalwart JMAP: the password reaches curl on stdin, never on a command line ──
jmap_curl() {
  _pw=$(printf '%s' "${STALWART_LOGIN_PASSWORD:-}" | sed 's/\\/\\\\/g; s/"/\\"/g')
  printf 'user = "%s:%s"\n' "$STALWART_USER" "$_pw" | curl -sfk -m 30 -K - "$@"
}
jmap_call() {  # <method> <args-json-file>: answer in $T/answer.json
  jq -n --arg m "$1" --slurpfile a "$2" \
    '{using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls: [[$m, $a[0], "0"]]}' > "$T/body.json" || return 1
  jmap_curl -H "Content-Type: application/json" --data-binary "@$T/body.json" -o "$T/answer.json" "$STALWART_URL/jmap/"
}
jmap_account() {
  [ -n "${STALWART_LOGIN_PASSWORD:-}" ] || return 1
  jmap_curl -o "$T/session.json" "$STALWART_URL/jmap/session" || return 1
  ACCOUNT=$(jq -r '.primaryAccounts["urn:stalwart:jmap"] // .primaryAccounts["urn:ietf:params:jmap:mail"] // empty' "$T/session.json")
  [ -n "$ACCOUNT" ]
}
# upload <fullchain.pem> <privkey.pem>: put the pair in stalwart's certificate store and hot reload it
upload() {
  jq -n --arg acct "$ACCOUNT" '{accountId: $acct, ids: null}' > "$T/args.json"
  jmap_call x:Certificate/get "$T/args.json" || return 1
  _id=$(jq -r '.methodResponses[0][1].list[0].id // empty' "$T/answer.json")
  jq -n --arg acct "$ACCOUNT" --arg id "$_id" --rawfile c "$1" --rawfile k "$2" '
    {certificate: {"@type": "Text", value: ($c | rtrimstr("\n"))}, privateKey: {"@type": "Text", secret: ($k | rtrimstr("\n"))}} as $p
    | {accountId: $acct} + (if $id == "" then {create: {default: $p}} else {update: {($id): $p}} end)' > "$T/args.json" || return 1
  jmap_call x:Certificate/set "$T/args.json" || return 1
  jq -e --arg id "$_id" '.methodResponses[0][1] | if $id == "" then (.created // {} | has("default")) else (.updated // {} | has($id)) end' \
    "$T/answer.json" >/dev/null || { echo "stalwart refused the certificate"; return 1; }
  jq -n --arg acct "$ACCOUNT" '{accountId: $acct, create: {a: {"@type": "ReloadTlsCertificates"}}}' > "$T/args.json"
  jmap_call x:Action/set "$T/args.json" || return 1
  jq -e '.methodResponses[0][1].created // {} | has("a")' "$T/answer.json" >/dev/null \
    || { echo "stalwart refused ReloadTlsCertificates"; return 1; }
}

sync_stalwart() {
  _files=0; _store=0
  remote "$DST_HOST" "cat $DST_DIR/fullchain.pem" > "$T/dst.pem" || { problem "cannot read $DST_HOST:$DST_DIR/fullchain.pem"; return; }
  [ "$(fp "$T/dst.pem")" = "$SRC_FP" ] || _files=1
  for _e in $STALWART_ENDPOINTS; do
    served "$_e" "$T/probe.pem" || continue
    [ "$(fp "$T/probe.pem")" = "$SRC_FP" ] && continue
    _store=1
    if expr "$(not_after "$T/probe.pem")" \> "$(not_after "$T/src.pem")" >/dev/null; then
      problem "$_e serves a newer certificate than the source, not overwriting it"
      return
    fi
  done
  if [ "$_files$_store" = 00 ]; then
    echo "stalwart: unchanged, nothing written or reloaded"
    return
  fi
  remote "$SRC_HOST" "cat $SRC_DIR/privkey.pem" > "$T/src.key" || { problem "cannot read the source key"; return; }
  _pub=$(openssl pkey -in "$T/src.key" -pubout 2>/dev/null)
  [ -n "$_pub" ] && [ "$_pub" = "$(openssl x509 -in "$T/src.pem" -noout -pubkey)" ] || { problem "source key does not match the source certificate"; return; }
  if [ "$_store" = 1 ]; then
    jmap_account || { problem "stalwart admin login failed, nothing changed"; return; }
  fi
  if [ "$_files" = 1 ]; then
    remote "$DST_HOST" "sudo cp -p $DST_DIR/fullchain.pem $DST_DIR/fullchain.pem.prev && sudo cp -p $DST_DIR/privkey.pem $DST_DIR/privkey.pem.prev" \
      || { problem "cannot back up the pair on $DST_HOST, nothing changed"; return; }
    # written in place: owner and mode stay as they are
    if ! { remote "$DST_HOST" "sudo tee $DST_DIR/fullchain.pem >/dev/null" < "$T/src.pem" \
        && remote "$DST_HOST" "sudo tee $DST_DIR/privkey.pem >/dev/null" < "$T/src.key"; }; then
      restore_files
      problem "cannot write the pair on $DST_HOST, previous pair restored"
      return
    fi
    echo "stalwart: files on $DST_HOST replaced"
  fi
  [ "$_store" = 1 ] || return
  if upload "$T/src.pem" "$T/src.key" && wait_serves "$STALWART_WAIT" "$SRC_FP" "$STALWART_ENDPOINTS"; then
    echo "stalwart: certificate replaced and hot reloaded"
    CHANGED=1
    return
  fi
  problem "stalwart does not serve the new certificate, rolling back"
  if [ "$_files" = 1 ]; then restore_files || problem "restoring the files failed"; fi
  if remote "$DST_HOST" "cat $DST_DIR/fullchain.pem" > "$T/old.pem" && remote "$DST_HOST" "cat $DST_DIR/privkey.pem" > "$T/old.key" \
      && [ "$(fp "$T/old.pem")" != "$SRC_FP" ]; then
    upload "$T/old.pem" "$T/old.key" || problem "re-applying the previous certificate failed"
  fi
}

restore_files() {
  remote "$DST_HOST" "sudo cp -p $DST_DIR/fullchain.pem.prev $DST_DIR/fullchain.pem && sudo cp -p $DST_DIR/privkey.pem.prev $DST_DIR/privkey.pem"
}

reload_maddy() {
  if serves "$SRC_FP" "$MADDY_ENDPOINTS"; then
    echo "maddy: serves the source certificate, no reload"
    return
  fi
  echo "maddy: waiting for its minute reload"
  wait_serves "$MADDY_WAIT" "$SRC_FP" "$MADDY_ENDPOINTS" && { CHANGED=1; return; }
  echo "maddy: sending its reload signal (SIGUSR2)"
  remote "$SRC_HOST" "docker kill -s USR2 maddy" >/dev/null || { problem "maddy reload signal failed"; return; }
  wait_serves "$MADDY_WAIT" "$SRC_FP" "$MADDY_ENDPOINTS" && { CHANGED=1; return; }
  problem "maddy still does not serve the certificate on disk after its reload signal"
}

CHANGED=0
SRC_FP=""
if ! remote "$SRC_HOST" "cat $SRC_DIR/fullchain.pem" > "$T/src.pem"; then
  problem "cannot read the source certificate on $SRC_HOST"
elif ! openssl x509 -in "$T/src.pem" -noout -ext subjectAltName 2>/dev/null | tr ',' '\n' | tr -d ' ' | grep -qxF "DNS:*.$CERT_DOMAIN"; then
  problem "source certificate is not the *.$CERT_DOMAIN wildcard"
elif ! valid_for "$T/src.pem" 1; then
  problem "source certificate on $SRC_HOST expires within a day"
else
  SRC_FP=$(fp "$T/src.pem")
  echo "source: $SRC_FP notAfter $(not_after "$T/src.pem")"
  sync_stalwart
  reload_maddy
fi

# What the ports serve now: fingerprint, expiry.
EXPIRING=""
for _e in $MADDY_ENDPOINTS $STALWART_ENDPOINTS; do
  served "$_e" "$T/probe.pem" || { problem "$_e presents no certificate"; continue; }
  _f=$(fp "$T/probe.pem"); _n=$(not_after "$T/probe.pem")
  echo "served $_e notAfter $_n $_f"
  [ -z "$SRC_FP" ] || [ "$_f" = "$SRC_FP" ] || problem "$_e does not serve the source certificate"
  [ "$CHANGED" = 0 ] || valid_for "$T/probe.pem" "$MIN_DAYS" || problem "$_e: new certificate is valid for less than $MIN_DAYS days"
  valid_for "$T/probe.pem" "$ALERT_DAYS" || EXPIRING="$EXPIRING
$_e  expires $_n"
done

# One alert per run: a failure is the failed run itself (base handler), which names this DAG.
if [ -n "$PROBLEMS" ]; then
  echo "FAILED: $PROBLEMS$EXPIRING"
  exit 1
fi
if [ -n "$EXPIRING" ]; then
  alert_fire mail_cert_expiry infra_mail-health 5 "Mail certificate expires within $ALERT_DAYS days" \
    "Served mail certificates near expiry:$EXPIRING

Renewal runs on oci-mail (acme.sh --cron, DNS-01)." "rotating_light,lock"
  alert_open mail_cert_expiry || { echo "the alert could not be published"; exit 1; }
else
  alert_clear mail_cert_expiry infra_mail-health "Mail certificates renewed" "Every mail port serves a certificate valid for more than $ALERT_DAYS days."
  echo "OK"
fi
