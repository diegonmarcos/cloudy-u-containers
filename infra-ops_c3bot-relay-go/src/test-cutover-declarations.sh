#!/usr/bin/env bash
# test-cutover-declarations.sh (#1873): the Go relay can only take over 10.0.0.6:3119 if the two build.json files agree.
# Checks: Go stage live <=> Node standby enabled; Go ports.app == Node ports.app (the port Caddy and the clients dial);
# Node standby port differs from it; the Go env_file is the Node deploy dir's .secrets; the external state volume is the
# Node project's volume (<basename of remote_path>_c3bot_relay_state); both compose.nix files read those keys.
# Then four mutations of the declarations must each be caught. Pure file checks, no network, runs anywhere.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
GO_DIR="$(cd "$here/.." && pwd)"
NODE_DIR="$(cd "$GO_DIR/../infra-ops_c3bot-relay" && pwd)"

check() { # $1 go build.json, $2 node build.json -> exit 0 ok, 1 with reasons
  python3 -I - "$1" "$2" "$GO_DIR/src/compose.nix" "$NODE_DIR/src/compose.nix" <<'PY'
import json, os, sys
g, n = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
gc, nc = open(sys.argv[3]).read(), open(sys.argv[4]).read()
bad = []
live = g.get("stage") == "live"
sb = (n.get("standby") or {}).get("enabled", False)
if live != sb: bad.append(f"Go stage live={live} but Node standby enabled={sb}: both or neither")
if live:
    co, rp = g.get("cutover") or {}, n["deploy"]["remote_path"]
    if g["ports"]["app"] != n["ports"]["app"]: bad.append(f"Go ports.app {g['ports']['app']} != Node ports.app {n['ports']['app']}")
    if g["containers"]["app"]["port"] != g["ports"]["app"]: bad.append("Go containers.app.port != ports.app")
    if n["standby"].get("host_port") in (None, n["ports"]["app"]): bad.append("Node standby.host_port missing or equal to ports.app")
    if co.get("secrets_env_file") != rp.rstrip("/") + "/.secrets": bad.append(f"secrets_env_file {co.get('secrets_env_file')} is not {rp}/.secrets")
    if co.get("state_volume") != os.path.basename(rp.rstrip("/")) + "_c3bot_relay_state": bad.append(f"state_volume {co.get('state_volume')} is not the Node project volume")
    if not str(co.get("state_file", "")).startswith("/state/"): bad.append("state_file is not under the /state mount")
for k in ("co.secrets_env_file", "co.state_volume", "co.state_file", "co.state_uid", "SHADOW_EPHEMERAL"):
    if k not in gc: bad.append(f"Go compose.nix does not read {k}")
for k in ("standby.host_port", 'C3BOT_A_BOT_TOKEN = ""', 'if standby then ""'):
    if k not in nc: bad.append(f"Node compose.nix lacks {k}")
for b in bad: print("  - " + b)
sys.exit(1 if bad else 0)
PY
}

fail=0
if check "$GO_DIR/build.json" "$NODE_DIR/build.json"; then echo "PASS declarations agree"; else echo "FAIL declarations"; fail=1; fi

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mutate() { # $1 name, $2 file(go|node), $3 python expression on d
  cp "$GO_DIR/build.json" "$tmp/g.json"; cp "$NODE_DIR/build.json" "$tmp/n.json"
  python3 -I -c "import json,sys; p=sys.argv[1]; d=json.load(open(p)); $3; json.dump(d,open(p,'w'))" "$tmp/$2.json"
  if check "$tmp/g.json" "$tmp/n.json" >/dev/null; then echo "FAIL mutation not caught: $1"; fail=1; else echo "PASS mutation caught: $1"; fi
}
mutate "Node standby off while Go is live" n "d['standby']['enabled']=False"
mutate "Go port differs from the Caddy port" g "d['ports']['app']=3129"
mutate "Node remote_path moved (secrets path stale)" n "d['deploy']['remote_path']='/opt/containers/c3bot-relay-node'"
mutate "standby on the live port" n "d['standby']['host_port']=3119"
exit $fail
