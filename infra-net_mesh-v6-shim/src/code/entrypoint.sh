#!/bin/bash
# mesh-v6-shim (#2178): answer on the VM's mesh IPv6 (ULA) wherever a service listens only on its mesh IPv4.
#
# Every mesh name carries an AAAA (hickory-dns: the VM's wg0 ULA), and a v6-first client dials it. Most services bind the
# VM's 10.0.0.N only, so that dial was refused. Per 30 s pass, for every TCP port with a listener on MESH_V4 and no listener
# on MESH_V6 / :: / *, start one socat (accept on [MESH_V6]:port, relay to MESH_V4:port); close the relay of a port whose
# v4 listener is gone. A service that binds v6 itself is never shadowed. Reads and listens only: no docker, no files outside /run.
set -u
MESH_V4="${MESH_V4:-10.0.0.6}"
MESH_V6="${MESH_V6:-fd0c:1d00::6}"
INTERVAL="${INTERVAL:-30}"
RUN=/run/mesh-v6-shim
mkdir -p "$RUN"

log() { printf '%s mesh-v6-shim: %s\n' "$(date -u +%FT%TZ)" "$*"; }

v4_ports() { ss -ltnH 2>/dev/null | awk -v a="$MESH_V4:" 'index($4,a)==1{print substr($4,length(a)+1)}' | sort -un; }

# ports answered on v6 by someone else: [MESH_V6]:p, [::]:p or *:p (dual-stack wildcard), excluding our own relays
v6_ports() {
  ss -ltnpH 2>/dev/null | awk -v a="[$MESH_V6]:" '
    $0 ~ /socat/ {next}
    index($4,a)==1 {print substr($4,length(a)+1); next}
    $4 ~ /^\[::\]:/ {sub(/^\[::\]:/,"",$4); print $4; next}
    $4 ~ /^\*:/ {sub(/^\*:/,"",$4); print $4}' | sort -un
}

reconcile() {
  local want have p pid
  want=$(v4_ports); have=$(v6_ports)
  for p in $want; do
    if printf '%s\n' "$have" | grep -qx "$p"; then continue; fi
    if [ -f "$RUN/$p.pid" ] && kill -0 "$(cat "$RUN/$p.pid")" 2>/dev/null; then continue; fi
    socat "TCP6-LISTEN:$p,bind=[$MESH_V6],fork,reuseaddr,ipv6-v6only=1" "TCP4:$MESH_V4:$p" &
    echo $! > "$RUN/$p.pid"
    log "relay [$MESH_V6]:$p -> $MESH_V4:$p"
  done
  for f in "$RUN"/*.pid; do
    [ -e "$f" ] || continue
    p=$(basename "$f" .pid); pid=$(cat "$f")
    if ! kill -0 "$pid" 2>/dev/null; then rm -f "$f"; continue; fi
    if ! printf '%s\n' "$want" | grep -qx "$p"; then kill "$pid" 2>/dev/null; rm -f "$f"; log "closed relay :$p (v4 listener gone)"; fi
  done
}

trap 'for f in "$RUN"/*.pid; do [ -e "$f" ] && kill "$(cat "$f")" 2>/dev/null; done; exit 0' TERM INT
if [ "${1:-}" = "once" ]; then reconcile; wait; exit 0; fi
log "start: v4=$MESH_V4 v6=$MESH_V6 every ${INTERVAL}s"
while :; do reconcile; sleep "$INTERVAL" & wait $!; done
