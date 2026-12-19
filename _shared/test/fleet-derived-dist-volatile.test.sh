#!/usr/bin/env bash
# #2201 a service whose src symlinks into the fleet-derived Caddy declarations (1_cloud-configs/dist/build-caddy.json, build-caddy-edge.json) renders
# from EVERY service and every APK web target, so its committed dist/ goes stale whenever an upstream declaration changes, with no commit in
# this repo to trigger a render (Ship 50503848803, 50506280870, 50509788950 red on infra-sec_caddy). Such a service must declare
# build.dist_volatile=true: Ship re-renders it every run and does not drift-check the committed copy.
# Run: bash _shared/test/fleet-derived-dist-volatile.test.sh   (from the repo root)
set -uo pipefail
cd "$(dirname "$0")/../.."
pass=0; fail=0
ck() { if [ "$2" = "$3" ]; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 (want '$3', got '$2')"; fail=$((fail+1)); fi; }
found=0
for l in infra-sec_caddy*/src/build-caddy.json infra-sec_caddy*/src/build-caddy-edge.json; do   # the services that render a Caddyfile (the others only read a route slice)
  [ -L "$l" ] || continue
  svc=${l%%/*}; found=$((found+1))
  ck "$svc renders from the fleet-derived Caddy declaration and is dist_volatile" "$(python3 -c "import json,sys;print(json.load(open('$svc/build.json')).get('build',{}).get('dist_volatile'))")" "True"
done
ck "at least the two edge Caddy services were found" "$([ "$found" -ge 2 ] && echo yes || echo no)" yes
# mutation: the REAL build.json of each service with the flag removed must make the same check fail (the guard is not vacuous)
t=$(mktemp -d)
for svc in infra-sec_caddy infra-sec_caddy-public; do
  python3 - "$svc/build.json" "$t/$svc.json" <<'P'
import json, sys
d = json.load(open(sys.argv[1])); d.get("build", {}).pop("dist_volatile", None); json.dump(d, open(sys.argv[2], "w"))
P
  ck "mutation: $svc without dist_volatile is caught" "$(python3 -c "import json;print(json.load(open('$t/$svc.json')).get('build',{}).get('dist_volatile'))")" "None"
done
rm -rf "$t"
echo "fleet-derived-dist-volatile: $pass passed, $fail failed"; [ "$fail" -eq 0 ]
