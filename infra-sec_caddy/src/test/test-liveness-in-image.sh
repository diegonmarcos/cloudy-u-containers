#!/usr/bin/env bash
# Guard (#2057): liveness.sh works inside the EXACT hub caddy image the rendered compose runs.
# The unit test (test-hub-liveness.sh) stubs nc; this one proves the image's own busybox:
#  - nc advertises -z, and nc -z -w tells an open local port from a closed one;
#  - pidof, wget and tr exist (the restart and alert paths use them);
#  - liveness.sh passes on an open port WITHOUT taking the "nc -z unavailable" fail-safe path,
#    and fails (counter 1, no restart yet) on a closed port.
# If this goes red, the healthcheck could pass silently: switch liveness.sh's probe to one that
# works in the image before shipping. Needs docker (CI: caddy-liveness-image-guard.yml).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/.."
COMPOSE="$SRC/../dist/compose/docker-compose.yml"
IMG="$(sed -n '/^{/,$p' "$COMPOSE" | jq -r '.services.caddy.image')"
[ -n "$IMG" ] && [ "$IMG" != null ] || { echo "FAIL: no caddy image in $COMPOSE"; exit 1; }
echo "image: $IMG"
docker pull -q "$IMG" >/dev/null
docker run --rm --network none -v "$SRC/liveness.sh:/liveness.sh:ro" --entrypoint /bin/sh "$IMG" -c '
fail=0; ok(){ echo "ok   $*"; }; bad(){ echo "FAIL $*"; fail=1; }
for t in nc pidof wget tr grep; do command -v $t >/dev/null 2>&1 && ok "$t present" || bad "$t missing"; done
nc --help 2>&1 | grep -q -- "-z" && ok "nc advertises -z" || bad "nc has no -z"
( while :; do nc -l -p 18443 </dev/null >/dev/null 2>&1; done ) &
L=$!
i=0; until nc -z -w 2 127.0.0.1 18443 >/dev/null 2>&1; do i=$((i+1)); [ $i -ge 20 ] && break; sleep 0.25; done
# The listener is one-shot nc in a loop: each probe consumes it, so give the loop time to re-listen.
seen=0; for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 0.3; nc -z -w 3 127.0.0.1 18443 >/dev/null 2>&1 && { seen=1; break; }; done
[ $seen = 1 ] && ok "nc -z sees the open port" || bad "nc -z misses an open port"
if nc -z -w 3 127.0.0.1 18444 >/dev/null 2>&1; then bad "nc -z reports a closed port open"; else ok "nc -z sees the closed port"; fi
export LIVENESS_LOG=/tmp/l.log LIVENESS_STATE=/tmp/s LIVENESS_CGROUP=/sys/fs/cgroup
: > /tmp/l.log
sleep 0.5; LIVENESS_PORT=18443 sh /liveness.sh; rc=$?
[ $rc = 0 ] && ok "liveness passes on the open port" || bad "liveness rc=$rc on the open port"
grep -q "unavailable" /tmp/l.log && bad "liveness took the fail-safe path (nc -z unavailable)" || ok "no fail-safe path"
LIVENESS_PORT=18444 sh /liveness.sh; rc=$?
[ $rc = 1 ] && [ "$(cat /tmp/s)" = 1 ] && ok "liveness fails on the closed port (1/3, no restart)" || bad "closed port: rc=$rc state=$(cat /tmp/s)"
grep -q "connect failed (1/3)" /tmp/l.log && ok "failure logged" || bad "failure not logged"
kill $L 2>/dev/null
exit $fail
'
