#!/bin/sh
# mail-sieve-subset-delivery-shadow.sh -- the imap_filter command of Maddy (maddy.conf.tpl) for the #1883 migration of
# the per-message classifier from jq+awk shell to the Rust `maddy-sorter deliver`.
#
# Same contract as mail-sieve-subset-delivery-time.sh (stdin RFC 822, argv {account_name} {sender} {rcpt_to} {subject},
# stdout folder + flags, exit status). Which engine ANSWERS is DELIVER_ENGINE (compose environment):
#
#   shadow (default)  the shell script answers, the Rust engine runs on the same message and is only COMPARED: one
#                     `[deliver-shadow] ok` or `[deliver-shadow] MISMATCH ...` line per message on stderr. Maddy does not
#                     surface imap_filter stderr in `docker logs maddy`, so the same result is also written to files under
#                     the data volume (#1883): DELIVER_SHADOW_DIR (default /data/deliver-shadow) holds `compare.log` (one
#                     timestamped line per message, newest kept when it grows past ~1 MiB) and `summary` (counters
#                     `ok=N mismatch=M rust_missing=K last=<UTC time> last_result=<result>`; `rust_missing` counts messages
#                     seen while the Rust binary was absent). Read them with `docker exec maddy cat /data/deliver-shadow/summary`.
#                     Whatever the Rust side does (crash, hang past 10 s, missing binary) or whatever the file writes do
#                     (volume full, read-only, no flock) cannot change the answer.
#   rust              the Rust engine answers; if it exits non-zero the shell script answers instead (rollback path
#                     kept per message, and the shell script stays in the image for a one-line switch back).
#   shell             the shell script only, exactly the pre-migration behaviour.
#
# Mail delivery must never break: the message is spooled to a temp file first so both engines read identical bytes,
# and if even that spool fails the shell script is exec'd directly on stdin.
REF="${DELIVER_REF:-/usr/local/bin/mail-sieve-subset-delivery-time}"
NEW="${DELIVER_NEW:-/usr/local/bin/maddy-sorter}"
ENGINE="${DELIVER_ENGINE:-shadow}"
SHADOW_DIR="${DELIVER_SHADOW_DIR:-/data/deliver-shadow}"

[ "$ENGINE" = "shell" ] && exec "$REF" "$@"

TMP="$(mktemp 2>/dev/null)" || exec "$REF" "$@"
trap 'rm -f "$TMP"' EXIT
cat > "$TMP"

run_new() {
  if command -v timeout >/dev/null 2>&1; then
    timeout 10 "$NEW" deliver "$@" < "$TMP"
  else
    "$NEW" deliver "$@" < "$TMP"
  fi
}

# record <ok|MISMATCH|rust_missing> <detail>: append one line to compare.log and bump the summary counters. Best effort
# in every step: it is the last thing a message passes through and must never change its answer or its exit status.
record() {
  ( mkdir -p "$SHADOW_DIR" 2>/dev/null || exit 0
    TS="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)"
    LOCK="$SHADOW_DIR/.lock"
    # Both branches give up after about 5 s so a killed filter cannot wedge delivery. The maddy image is busybox: its
    # flock has no -w (the first live deploy of this recorder wrote only the empty lock file because of it) and its
    # sleep takes whole seconds only, so the lock is polled with the portable `flock -n` and a nap that counts a full
    # second as ten tenths.
    n=0
    nap() { sleep 0.1 2>/dev/null || { sleep 1; n=$((n+9)); }; n=$((n+1)); }
    if command -v flock >/dev/null 2>&1; then
      exec 9>"$LOCK" || exit 0
      until flock -n 9 2>/dev/null; do
        [ "$n" -gt 50 ] && exit 0
        nap
      done
    else
      # no flock: a mkdir lock
      while ! mkdir "$LOCK.d" 2>/dev/null; do
        [ "$n" -gt 50 ] && { rmdir "$LOCK.d" 2>/dev/null; exit 0; }
        nap
      done
      trap 'rmdir "$LOCK.d" 2>/dev/null' EXIT
    fi
    printf '%s %s %s\n' "$TS" "$1" "$2" >> "$SHADOW_DIR/compare.log"
    if [ "$(wc -c < "$SHADOW_DIR/compare.log" 2>/dev/null || echo 0)" -gt 1048576 ]; then
      tail -n 2000 "$SHADOW_DIR/compare.log" > "$SHADOW_DIR/compare.log.tmp" 2>/dev/null \
        && mv "$SHADOW_DIR/compare.log.tmp" "$SHADOW_DIR/compare.log"
    fi
    OK=0; MM=0; RM=0
    if [ -f "$SHADOW_DIR/summary" ]; then
      for kv in $(cat "$SHADOW_DIR/summary" 2>/dev/null); do
        case "$kv" in ok=*) OK="${kv#ok=}";; mismatch=*) MM="${kv#mismatch=}";; rust_missing=*) RM="${kv#rust_missing=}";; esac
      done
    fi
    case "$OK$MM$RM" in *[!0-9]*) OK=0; MM=0; RM=0;; esac
    case "$1" in ok) OK=$((OK+1));; MISMATCH) MM=$((MM+1));; rust_missing) RM=$((RM+1));; esac
    printf 'ok=%s mismatch=%s rust_missing=%s last=%s last_result=%s\n' "$OK" "$MM" "$RM" "$TS" "$1" > "$SHADOW_DIR/summary.tmp" \
      && mv "$SHADOW_DIR/summary.tmp" "$SHADOW_DIR/summary"
  ) 2>/dev/null
  return 0
}

if [ "$ENGINE" = "rust" ] && [ -x "$NEW" ]; then
  NOUT="$(run_new "$@" 2>/dev/null)"
  NRC=$?
  if [ "$NRC" = 0 ]; then
    printf '%s' "$NOUT"
    exit 0
  fi
  printf '[deliver] rust engine failed rc=%s, falling back to the shell script\n' "$NRC" >&2
fi

OUT="$("$REF" "$@" < "$TMP")"
RC=$?

if [ "$ENGINE" = "shadow" ] && [ -x "$NEW" ]; then
  NOUT="$(run_new "$@" 2>/dev/null)"
  NRC=$?
  if [ "$NRC" = "$RC" ] && [ "$NOUT" = "$OUT" ]; then
    printf '[deliver-shadow] ok\n' >&2
    record ok "shell_rc=$RC"
  else
    DETAIL="$(printf 'shell_rc=%s rust_rc=%s shell_out=%s rust_out=%s' "$RC" "$NRC" "$(printf '%s' "$OUT" | tr '\n' '|')" "$(printf '%s' "$NOUT" | tr '\n' '|')")"
    printf '[deliver-shadow] MISMATCH %s\n' "$DETAIL" >&2
    record MISMATCH "$DETAIL"
  fi
elif [ "$ENGINE" = "shadow" ]; then
  record rust_missing "no executable $NEW, shell answered rc=$RC"
fi

printf '%s' "$OUT"
exit "$RC"
