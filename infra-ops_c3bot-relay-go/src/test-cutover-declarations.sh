#!/usr/bin/env bash
# test-cutover-declarations.sh (#1873): the Node relay must keep serving 10.0.0.6:3119 whenever the Go port cannot.
#
# Regression of the 2026-12-09 08:19Z outage (Ship 48255805954, commit e8968e03): both relay services declared
# ports.app 3119 and shipped in the same run. The deploy engine (cloud-ship-container-step-deploy-compose.sh,
# address-aware socket eviction) evicts every container holding the service's ports.app, read from build.json, not
# from the port the compose actually binds. The Go deploy evicted the Node relay, then the Node deploy (moved to a
# standby port in its compose, still ports.app 3119 in build.json) evicted the freshly started Go relay: :3119 unserved.
#
# Rule enforced here (fail closed): the Go relay may not declare the Node relay's app port, and the Node relay may not
# be moved off it, unless the engine restores an evicted container when the new one fails its health check
# (cutover.engine_evict_rollback, which must name the engine commit that provides it). Without that, a Go container
# that does not start would leave nobody on :3119. The 08:19Z declarations are kept as a fixture that must be rejected,
# plus mutations; and the current declarations must pass.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
GO_DIR="$(cd "$here/.." && pwd)"
NODE_DIR="$(cd "$GO_DIR/../infra-ops_c3bot-relay" && pwd)"

check() { # $1 go build.json, $2 node build.json -> exit 0 ok, 1 with reasons
  python3 -I - "$1" "$2" <<'PY'
import json, os, sys
g, n = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
bad = []
held = lambda d: bool(d.get("ship_hold") or (d.get("build") or {}).get("ship_hold") or d.get("enabled") is False)
same_host = (g.get("deploy") or {}).get("host") == (n.get("deploy") or {}).get("host")
gp, np_ = (g.get("ports") or {}).get("app"), (n.get("ports") or {}).get("app")
live = g.get("stage") == "live"
standby = (n.get("standby") or {}).get("enabled", False)
rollback = str((g.get("cutover") or {}).get("engine_evict_rollback") or "")
if same_host and gp == np_ and not held(n) and not held(g) and not rollback:
    bad.append(f"Go and Node both declare ports.app {gp} on one host: a Ship evicts one with the other, nothing proves the new one is up")
if (live or standby or gp == np_) and not rollback:
    bad.append("cutover declared without cutover.engine_evict_rollback: a Go container that does not start would leave :%s unserved" % np_)
if standby and not live:
    bad.append("Node standby without a live Go relay: nobody serves the app port")
if live and not standby and not held(n):
    bad.append("Go live while the Node relay still ships on the same port")
if live:
    co, rp = g.get("cutover") or {}, n["deploy"]["remote_path"]
    if co.get("secrets_env_file") != rp.rstrip("/") + "/.secrets": bad.append("secrets_env_file is not the Node deploy dir .secrets")
    if co.get("state_volume") != os.path.basename(rp.rstrip("/")) + "_c3bot_relay_state": bad.append("state_volume is not the Node project volume")
for b in bad: print("  - " + b)
sys.exit(1 if bad else 0)
PY
}

fail=0
if check "$GO_DIR/build.json" "$NODE_DIR/build.json"; then echo "PASS current declarations keep the Node relay serving"; else echo "FAIL current declarations"; fail=1; fi

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
# Fixture: the declarations shipped at 08:19Z (e8968e03), reduced to the fields the engine and this check read.
cat > "$tmp/g0819.json" <<'J'
{"name":"c3bot-relay-go","stage":"live","ports":{"app":3119,"shadow_was":3129},"deploy":{"host":"oci-apps","remote_path":"/opt/containers/c3bot-relay-go"},
 "cutover":{"secrets_env_file":"/opt/containers/c3bot-relay/.secrets","state_volume":"c3bot-relay_c3bot_relay_state","state_file":"/state/c3bot-relay/state.json","state_uid":"1000:1000"}}
J
cat > "$tmp/n0819.json" <<'J'
{"name":"c3bot-relay","ports":{"app":3119,"standby":3139},"deploy":{"host":"oci-apps","remote_path":"/opt/containers/c3bot-relay"},"standby":{"enabled":true,"host_port":3139}}
J
if check "$tmp/g0819.json" "$tmp/n0819.json" >/dev/null; then echo "FAIL the 08:19Z outage declarations are accepted"; fail=1; else echo "PASS the 08:19Z outage declarations are rejected"; fi

mutate() { # $1 name, $2 file(g|n), $3 python statement on d
  cp "$GO_DIR/build.json" "$tmp/g.json"; cp "$NODE_DIR/build.json" "$tmp/n.json"
  python3 -I -c "import json,sys; p=sys.argv[1]; d=json.load(open(p)); $3; json.dump(d,open(p,'w'))" "$tmp/$2.json"
  if check "$tmp/g.json" "$tmp/n.json" >/dev/null; then echo "FAIL mutation not caught: $1"; fail=1; else echo "PASS mutation caught: $1"; fi
}
mutate "Go takes the Node port without an eviction rollback" g "d['ports']['app']=3119"
mutate "Go declared live without an eviction rollback" g "d['stage']='live'"
mutate "Node moved to standby, Go still shadow" n "d['standby']={'enabled':True,'host_port':3139}"
mutate "Go live with a stale secrets path" g "d['stage']='live'; d['cutover']={'engine_evict_rollback':'x','secrets_env_file':'/nope/.secrets','state_volume':'c3bot-relay_c3bot_relay_state'}; d['ports']['app']=3119"
exit $fail
