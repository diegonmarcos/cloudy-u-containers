#!/bin/sh
# deliver-shadow-gate.sh <summary-file|-> <shadow-start YYYY-MM-DD> [today YYYY-MM-DD] -- the #1883 decision for the
# DELIVER_ENGINE=shadow time-box. Read the summary with:
#   docker exec maddy cat /data/deliver-shadow/summary | sh deliver-shadow-gate.sh - 2026-12-14
# Rule (decision 2026-12-14): switch to rust once mismatch=0, rust_missing=0 and ok >= 500 compared messages; the shadow
# classifies every message twice on the 1 GB mail VM, so it is time-boxed to 7 days from its start: on day 7 it either
# switches or is turned off (DELIVER_ENGINE=shell) until the mismatches are fixed.
# Prints one line, exit status: 0 SWITCH (set DELIVER_ENGINE=rust), 10 WAIT (inside the 7 days, not enough evidence yet),
# 20 TURN-OFF (day 7 reached without the evidence: set DELIVER_ENGINE=shell), 2 usage or unreadable summary.
MIN=500
DAYS=7
src="$1"; start="$2"; today="${3:-$(date -u +%Y-%m-%d)}"
[ -n "$src" ] && [ -n "$start" ] || { echo "usage: deliver-shadow-gate.sh <summary-file|-> <start YYYY-MM-DD> [today]"; exit 2; }
line="$(if [ "$src" = - ]; then cat; else cat "$src"; fi 2>/dev/null | head -n 1)"
ok=; mm=; rm_=
for kv in $line; do
  case "$kv" in ok=*) ok="${kv#ok=}";; mismatch=*) mm="${kv#mismatch=}";; rust_missing=*) rm_="${kv#rust_missing=}";; esac
done
case "$ok$mm$rm_" in ''|*[!0-9]*) echo "UNREADABLE summary: '$line'"; exit 2;; esac
[ -n "$ok" ] && [ -n "$mm" ] && [ -n "$rm_" ] || { echo "UNREADABLE summary: '$line'"; exit 2; }
s=$(date -u -d "$start" +%s 2>/dev/null) && t=$(date -u -d "$today" +%s 2>/dev/null) || { echo "bad date"; exit 2; }
age=$(( (t - s) / 86400 ))
compared=$((ok + mm))
if [ "$mm" = 0 ] && [ "$rm_" = 0 ] && [ "$compared" -ge "$MIN" ]; then
  echo "SWITCH day=$age ok=$ok mismatch=$mm rust_missing=$rm_ compared=$compared (>= $MIN): set DELIVER_ENGINE=rust"
  exit 0
fi
if [ "$age" -ge "$DAYS" ]; then
  echo "TURN-OFF day=$age ok=$ok mismatch=$mm rust_missing=$rm_ compared=$compared: shadow time-box over without the evidence, set DELIVER_ENGINE=shell until the mismatches are fixed"
  exit 20
fi
echo "WAIT day=$age/$DAYS ok=$ok mismatch=$mm rust_missing=$rm_ compared=$compared (need mismatch=0 rust_missing=0 compared>=$MIN)"
exit 10
