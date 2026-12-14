#!/bin/bash
# #1883: the shadow time-box decision (deliver-shadow-gate.sh) on every branch, then mutants of the script.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
G="${1:-$HERE/deliver-shadow-gate.sh}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fail=0; ok(){ echo "  ok   $1"; }; bad(){ echo "  FAIL $1"; fail=1; }
t() { # <summary> <start> <today> <want exit> <want word> <name> [script]
  local out rc
  out="$(printf '%s\n' "$1" | sh "${7:-$G}" - "$2" "$3")"; rc=$?
  [ "$rc" = "$4" ] && [ "${out%% *}" = "$5" ] && ok "$6" || bad "$6: rc $rc out '$out'"
}
suite() {
  local S="${1:-$G}"
  t "ok=600 mismatch=0 rust_missing=0 last=x last_result=ok" 2026-12-14 2026-12-17 0 SWITCH "clean, 600 messages, day 3: switch" "$S"
  t "ok=500 mismatch=0 rust_missing=0 last=x last_result=ok" 2026-12-14 2026-12-15 0 SWITCH "exactly 500 compared switches" "$S"
  t "ok=499 mismatch=0 rust_missing=0 last=x last_result=ok" 2026-12-14 2026-12-17 10 WAIT "499 compared inside the window waits" "$S"
  t "ok=900 mismatch=1 rust_missing=0 last=x last_result=MISMATCH" 2026-12-14 2026-12-17 10 WAIT "one mismatch inside the window waits" "$S"
  t "ok=900 mismatch=0 rust_missing=2 last=x last_result=ok" 2026-12-14 2026-12-17 10 WAIT "rust_missing waits" "$S"
  t "ok=900 mismatch=1 rust_missing=0 last=x last_result=MISMATCH" 2026-12-14 2026-12-21 20 TURN-OFF "day 7 with a mismatch: turn off" "$S"
  t "ok=120 mismatch=0 rust_missing=0 last=x last_result=ok" 2026-12-14 2026-12-21 20 TURN-OFF "day 7 below 500: turn off" "$S"
  t "ok=700 mismatch=0 rust_missing=0 last=x last_result=ok" 2026-12-14 2026-12-21 0 SWITCH "day 7 with the evidence switches" "$S"
  t "garbage" 2026-12-14 2026-12-21 2 UNREADABLE "unreadable summary is not a decision" "$S"
  t "" 2026-12-14 2026-12-21 2 UNREADABLE "empty summary (no deploy yet) is not a decision" "$S"
}
echo "1. the gate"; suite; real=$fail
echo "2. mutants"
mut() { sed "$2" "$G" > "$T/m.sh"; cmp -s "$G" "$T/m.sh" && { bad "mutant $1 changed nothing"; return; }
  fail=0; ( suite "$T/m.sh" ) > "$T/m.out" 2>&1; grep -q FAIL "$T/m.out" && echo "  ok   mutant $1 caught" || { echo "  FAIL mutant $1 survived"; real=1; }; }
mut min-400 's/^MIN=500/MIN=400/'
mut days-8 's/^DAYS=7/DAYS=8/'
mut ignores-mismatch 's/\[ "\$mm" = 0 \] && //'
mut ignores-rust-missing 's/\[ "\$rm_" = 0 \] && //'
mut ge-to-gt 's/-ge "\$MIN"/-gt "$MIN"/'
exit $real
