#!/usr/bin/env bash
# Guard (#2057): the hub caddy carries a REAL liveness check that restarts a stalled edge.
#  1. compose.nix declares a healthcheck that runs /etc/caddy/liveness.sh, mounts that script
#     from configs/, and flake.nix copies src/liveness.sh into configs/;
#  2. the memory limit is above the old 192M cap and memswap stays == memory (#1898);
#  3. behaviour, with stubbed nc/pidof/kill: a connect that answers passes and resets the counter;
#     one or two failures fail the check WITHOUT touching caddy; the THIRD consecutive failure ends
#     caddy (TERM, then KILL if it is still there); every failure logs the cgroup memory state;
#     a forced restart posts one ntfy alert (never on failures 1-2);
#     an image whose nc has no -z passes and never kills (a missing tool must not restart the edge).
# Each behaviour rule is proven by a mutation of liveness.sh that must turn this test red.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/.."
fail=0; ok(){ echo "ok   $*"; }; bad(){ echo "FAIL $*" >&2; fail=1; }

# ── 1-2: declarations ────────────────────────────────────────────────────────
C="$SRC/compose.nix"
grep -q '"/etc/caddy/liveness.sh"' "$C" && grep -q 'healthcheck = {' "$C" \
  && ok "compose healthcheck runs /etc/caddy/liveness.sh" || bad "compose healthcheck missing"
grep -q '"./configs/liveness.sh:/etc/caddy/liveness.sh:ro"' "$C" \
  && ok "liveness.sh mounted read-only" || bad "liveness.sh mount missing"
grep -q 'cp ${./liveness.sh} .*\$out/configs/liveness.sh' "$SRC/flake.nix" \
  && ok "flake copies liveness.sh into configs/" || bad "flake does not render configs/liveness.sh"
grep -q 'restart = "unless-stopped";' "$C" && ok "restart=unless-stopped (what brings caddy back)" \
  || bad "restart policy is not unless-stopped"
mem=$(sed -n 's/.*limits *= { memory = "\([0-9]*\)M"; };.*/\1/p' "$C" | head -1)
swp=$(sed -n 's/.*memswap_limit = "\([0-9]*\)M";.*/\1/p' "$C" | head -1)
[ -n "$mem" ] && [ "$mem" -gt 192 ] && ok "memory limit ${mem}M > 192M" || bad "memory limit ${mem:-?}M not raised"
[ "$mem" = "$swp" ] && ok "memswap_limit == memory (${swp}M)" || bad "memswap ${swp:-?}M != memory ${mem:-?}M"

# ── 3: behaviour ─────────────────────────────────────────────────────────────
WORK="$(mktemp -d)"; trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/cg"
printf '150000000\n' > "$WORK/cg/memory.current"
printf '201326592\n' > "$WORK/cg/memory.max"
printf 'low 0\nhigh 0\nmax 42\noom 0\n' > "$WORK/cg/memory.events"
printf 'some avg10=55.00\n' > "$WORK/cg/memory.pressure"
cat > "$WORK/bin/nc" <<'EOF'
#!/bin/sh
case "$1" in --help) [ -f "$NC_NOZ" ] && echo "usage: nc [-l] HOST PORT" || echo "usage: nc [-z] [-w SEC] HOST PORT"; exit 1;; esac
[ -f "$NC_UP" ] && exit 0 || exit 1
EOF
cat > "$WORK/bin/pidof" <<'EOF'
#!/bin/sh
[ -f "$CADDY_ALIVE" ] && echo 4242 || exit 1
EOF
cat > "$WORK/bin/kill" <<'EOF'
#!/bin/sh
echo "$*" >> "$KILLS"
[ "$1" = "-KILL" ] && rm -f "$CADDY_ALIVE"
[ -f "$TERM_WORKS" ] && rm -f "$CADDY_ALIVE"
exit 0
EOF
cat > "$WORK/bin/wget" <<'EOF'
#!/bin/sh
echo "$*" >> "$ALERTS"; exit 0
EOF
chmod +x "$WORK/bin/"*

# run_case SCRIPT -> sets RC; env controls the stubs
run() {
  PATH="$WORK/bin:$PATH" NC_UP="$WORK/up" NC_NOZ="$WORK/noz" CADDY_ALIVE="$WORK/alive" \
  TERM_WORKS="$WORK/termworks" KILLS="$WORK/kills" ALERTS="$WORK/alerts" LIVENESS_NTFY=http://ntfy.test/t \
  LIVENESS_STATE="$WORK/state" LIVENESS_LOG="$WORK/log" LIVENESS_CGROUP="$WORK/cg" \
  LIVENESS_GRACE=0 LIVENESS_KILL="$WORK/bin/kill" sh "$1" >/dev/null 2>&1 && RC=0 || RC=$?
}
reset() { rm -f "$WORK/up" "$WORK/noz" "$WORK/termworks" "$WORK/kills" "$WORK/alerts" "$WORK/state" "$WORK/log"; touch "$WORK/alive" "$WORK/kills" "$WORK/alerts"; }

# behaviour SCRIPT -> 0 when every rule holds, else prints the broken rule
behaviour() {
  local s="$1" r=0
  reset; touch "$WORK/up"; run "$s"
  { [ "$RC" = 0 ] && [ ! -s "$WORK/kills" ]; } || { echo "rule: answering :443 passes"; r=1; }
  reset; run "$s"; run "$s"
  { [ "$RC" != 0 ] && [ ! -s "$WORK/kills" ]; } || { echo "rule: 2 failures fail without killing"; r=1; }
  [ ! -s "$WORK/alerts" ] || { echo "rule: no alert before the threshold"; r=1; }
  grep -q 'memory.events: .*max 42' "$WORK/log" 2>/dev/null || { echo "rule: failure logs memory.events"; r=1; }
  grep -q 'memory.pressure: some avg10=55.00' "$WORK/log" 2>/dev/null || { echo "rule: failure logs memory.pressure"; r=1; }
  run "$s"
  { [ "$RC" != 0 ] && grep -q -- '-TERM 4242' "$WORK/kills" && grep -q -- '-KILL 4242' "$WORK/kills"; } \
    || { echo "rule: 3rd failure TERMs then KILLs a caddy that stays"; r=1; }
  { [ "$(wc -l < "$WORK/alerts")" -eq 1 ] && grep -q 'Title: Hub caddy :443 stalled' "$WORK/alerts" && grep -q 'http://ntfy.test/t' "$WORK/alerts"; } \
    || { echo "rule: a forced restart posts one ntfy alert"; r=1; }
  reset; touch "$WORK/termworks"; run "$s"; run "$s"; run "$s"
  { grep -q -- '-TERM 4242' "$WORK/kills" && ! grep -q -- '-KILL' "$WORK/kills"; } \
    || { echo "rule: no KILL when TERM ended caddy"; r=1; }
  reset; run "$s"; run "$s"; touch "$WORK/up"; run "$s"; rm -f "$WORK/up"; run "$s"; run "$s"
  [ ! -s "$WORK/kills" ] || { echo "rule: a success resets the counter"; r=1; }
  reset; touch "$WORK/noz"; run "$s"; run "$s"; run "$s"; run "$s"
  { [ "$RC" = 0 ] && [ ! -s "$WORK/kills" ]; } || { echo "rule: no nc -z -> pass, never kill"; r=1; }
  return $r
}

S="$SRC/liveness.sh"
if out=$(behaviour "$S"); then ok "liveness.sh behaviour (pass, threshold 3, TERM->KILL, reset, memory log, fail-safe)"
else bad "liveness.sh behaviour: $out"; fi

# ── mutations: each must break behaviour ─────────────────────────────────────
mutate() { # name sed-expr
  local m="$WORK/mut.sh"; sed -e "$2" "$S" > "$m"
  cmp -s "$S" "$m" && { bad "mutation '$1' did not apply"; return; }
  if behaviour "$m" >/dev/null; then bad "mutation '$1' NOT caught"; else ok "mutation '$1' caught"; fi
}
mutate "never kills"            's/^  \$KILL -TERM .*/  :/'
mutate "kill on first failure"  's/THRESHOLD:-3/THRESHOLD:-1/'
mutate "no KILL fallback"       's/\&\& \$KILL -KILL .*/\&\& :/'
mutate "counter never resets"   's/^  echo 0 > "\$STATE"$/  :/'
mutate "no memory evidence"     's/memory.events memory.pressure/memory.current/'
mutate "no nc fail-safe"        's/^if ! nc --help.*/if false; then/'
mutate "no ntfy alert"          's/^  wget -q -T 10 /  : /'
mutate "probe never fails"      's/^if nc -z -w 5 .*/if true; then/'

exit $fail
