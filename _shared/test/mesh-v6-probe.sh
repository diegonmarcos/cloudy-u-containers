#!/usr/bin/env bash
# mesh-v6-probe.sh (#2178 R3): for every "dns:port" on stdin, print one JSON line {"key":..,"aaaa":..,"http6":0|1}.
# aaaa = the name's AAAA record as the mesh resolver answers it ("" = v4-only by declaration); http6 = 1 when a TCP connection to
# [aaaa]:port is accepted. Run it on a mesh member (it needs the mesh resolver and the fd0c:1d00:: route). Read-only.
# Output feeds service-liveness-guard.py --v6 (jq -s 'from_entries').
while read -r key _; do
  [ -n "$key" ] || continue
  host=${key%:*}; port=${key##*:}
  aaaa=$(getent ahostsv6 "$host" 2>/dev/null | awk '$2=="STREAM"{print $1; exit}')
  ok=0
  if [ -n "$aaaa" ] && timeout 6 bash -c "exec 3<>/dev/tcp/$aaaa/$port" 2>/dev/null; then ok=1; fi
  printf '{"key":"%s","aaaa":"%s","http6":%s}\n' "$key" "$aaaa" "$ok"
done
