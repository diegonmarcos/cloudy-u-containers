#!/bin/bash
# #1883: the DELIVER_ENGINE=shadow wrapper must leave its comparison result in a file under the data volume
# (docker logs maddy never shows imap_filter stderr). Runs the real wrapper with a stub shell classifier and a stub Rust
# engine and asserts: compare.log lines, summary counters, answers and exit status untouched by the file writes, no
# files in the other engines, concurrent runs lose no count. Then proves every assertion red by mutating the wrapper.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
WRAP="${1:-$HERE/mail-sieve-subset-delivery-shadow.sh}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0; ok(){ echo "  ok   $1"; }; bad(){ echo "  FAIL $1"; fail=1; }

# The maddy image is busybox: its flock has no -w (and its sleep no fractions). Every suite below runs with a flock
# that behaves like busybox's (refuses -w, locks with -n), so a wrapper that needs util-linux flock goes red.
REAL_FLOCK="$(command -v flock || true)"
if [ -n "$REAL_FLOCK" ]; then
  mkdir -p "$T/bb"
  cat > "$T/bb/flock" <<S
#!/bin/sh
for a in "\$@"; do [ "\$a" = -w ] && { echo "flock: invalid option -- w" >&2; exit 1; }; done
exec "$REAL_FLOCK" "\$@"
S
  chmod +x "$T/bb/flock"
  PATH="$T/bb:$PATH"
fi

cat > "$T/ref" <<'S'
#!/bin/sh
cat >/dev/null; printf 'INBOX\n'; exit "${REF_RC:-0}"
S
cat > "$T/new_same" <<'S'
#!/bin/sh
cat >/dev/null; printf 'INBOX\n'; exit "${REF_RC:-0}"
S
cat > "$T/new_diff" <<'S'
#!/bin/sh
cat >/dev/null; printf 'Spam\n'; exit 0
S
chmod +x "$T/ref" "$T/new_same" "$T/new_diff"

run() { # <wrapper> <engine> <new> <dir> -> stdout of the wrapper; rc in $RC
  OUT="$(printf 'From: a@b\n\nbody\n' | DELIVER_ENGINE="$2" DELIVER_REF="$T/ref" DELIVER_NEW="$3" DELIVER_SHADOW_DIR="$4" sh "$1" acct a@b c@d subj 2>/dev/null)"; RC=$?
}
suite() { # <wrapper>; prints failures through bad()
  local W="$1" D="$T/d.$RANDOM"
  run "$W" shadow "$T/new_same" "$D"
  [ "$OUT" = INBOX ] && [ "$RC" = 0 ] && ok "answer INBOX rc 0 while shadow agrees" || bad "agree: answer '$OUT' rc $RC"
  grep -q ' ok shell_rc=0$' "$D/compare.log" 2>/dev/null && ok "compare.log has the ok line" || bad "compare.log lacks the ok line"
  run "$W" shadow "$T/new_same" "$D"
  [ "$(cat "$D/summary" 2>/dev/null | sed 's/ last=.*//')" = "ok=2 mismatch=0 rust_missing=0" ] && ok "summary counts two ok" || bad "summary after two ok: $(cat "$D/summary" 2>/dev/null)"
  run "$W" shadow "$T/new_diff" "$D"
  [ "$OUT" = INBOX ] && [ "$RC" = 0 ] && ok "a mismatching Rust answer never changes the shell answer" || bad "mismatch: answer '$OUT' rc $RC"
  grep -q ' MISMATCH shell_rc=0 rust_rc=0 shell_out=INBOX rust_out=Spam$' "$D/compare.log" 2>/dev/null && ok "compare.log has the MISMATCH line with both outputs" || bad "compare.log lacks the MISMATCH line"
  sed 's/ last=.*last_result=/ last_result=/' "$D/summary" 2>/dev/null | grep -qx 'ok=2 mismatch=1 rust_missing=0 last_result=MISMATCH' && ok "summary counts the mismatch" || bad "summary after mismatch: $(cat "$D/summary" 2>/dev/null)"
  run "$W" shadow "$T/absent" "$D"
  [ "$OUT" = INBOX ] && [ "$RC" = 0 ] && sed 's/ last=.*//' "$D/summary" | grep -qx 'ok=2 mismatch=1 rust_missing=1' && ok "missing Rust binary: shell answers, rust_missing counted" || bad "rust missing: '$OUT' rc $RC $(cat "$D/summary" 2>/dev/null)"
  REF_RC=3 run "$W" shadow "$T/new_same" "$D"
  [ "$RC" = 3 ] && ok "shell exit status is passed through" || bad "exit status $RC, want 3"
  local U="$T/ro"; mkdir -p "$U"; : > "$U/blocker"
  run "$W" shadow "$T/new_same" "$U/blocker/sub"
  [ "$OUT" = INBOX ] && [ "$RC" = 0 ] && ok "an unwritable data dir cannot change the answer" || bad "unwritable: '$OUT' rc $RC"
  local E="$T/e.$RANDOM"
  run "$W" shell "$T/new_same" "$E"; [ ! -e "$E" ] && ok "engine shell writes nothing" || bad "engine shell wrote $E"
  run "$W" rust "$T/new_same" "$E"; [ ! -e "$E" ] && ok "engine rust writes nothing" || bad "engine rust wrote $E"
  local C="$T/c.$RANDOM" i
  for i in $(seq 1 25); do ( run "$W" shadow "$T/new_same" "$C" ) & done; wait
  [ "$(wc -l < "$C/compare.log")" = 25 ] && sed 's/ last=.*//' "$C/summary" | grep -qx 'ok=25 mismatch=0 rust_missing=0' && ok "25 concurrent messages: 25 log lines, counter 25" || bad "concurrency: $(wc -l < "$C/compare.log" 2>/dev/null) lines, $(cat "$C/summary" 2>/dev/null)"
}

echo "1. the real wrapper"
suite "$WRAP"
grep -q 'SHADOW_DIR="${DELIVER_SHADOW_DIR:-/data/deliver-shadow}"' "$WRAP" && ok "default directory is /data/deliver-shadow (the maddy_data volume)" || bad "default directory is not under the /data volume"
real_fail=$fail

echo "2. mutations: each must turn the suite red"
mut() { # <name> <sed expr>
  sed "$2" "$WRAP" > "$T/mut.sh"
  if cmp -s "$WRAP" "$T/mut.sh"; then bad "mutation $1 did not change the wrapper"; return; fi
  fail=0; ( suite "$T/mut.sh" ) > "$T/mut.out" 2>&1; grep -q FAIL "$T/mut.out" && echo "  ok   mutation $1 caught" || { echo "  FAIL mutation $1 survived"; real_fail=1; }
}
mut no-ok-record 's/^    record ok .*$/    :/'
mut no-mismatch-record 's/^    record MISMATCH .*$/    :/'
mut no-missing-record 's/^  record rust_missing .*$/  :/'
mut ignores-dir-env 's#\${DELIVER_SHADOW_DIR:-/data/deliver-shadow}#/nonexistent/x#'
mut no-counter-bump 's/ok) OK=\$((OK+1));;/ok) :;;/'
mut flock-w-only 's/until flock -n 9 2>\/dev\/null; do/until flock -w 5 9 2>\/dev\/null; do/'
mut write-failure-kills-answer 's/^  return 0$/  return 1/; s/^    record ok \(.*\)$/    record ok \1 || exit 9/'
exit $real_fail
