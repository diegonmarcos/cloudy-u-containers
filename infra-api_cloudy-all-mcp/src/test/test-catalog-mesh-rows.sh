#!/usr/bin/env bash
# Guard (#2057): the router's mesh URLs for cloudy-c3-mcp and cloudy-android-mcp reach cloud-infra-mcp
# directly, so the router does not depend on its public bearer fallback for the fleet control plane.
#  1. hickory owns an A row for each name, on cloud-infra-mcp's VM (oci-apps 10.0.0.6), so the name
#     does not fall to the wildcard (the hub, where nothing listens on the port);
#  2. both catalogs (TypeScript catalog.ts and the Go shadow catalog.go) dial cloud-infra-mcp's
#     declared port; android uses its /mcp-android endpoint (#1495), never :3110 (jev-sidecar).
#  3. (2026-12-09) the five other mesh-first entries (cloudy-cgc-pub-mcp, cloud-me-cgc-pvt-mcp,
#     g-workspace-mcp, g-personal-mcp, c3-services-mcp) have owned rows on their backing container's VM
#     (oci-apps 10.0.0.6) and both catalogs dial the port that container declares.
# Each rule is proven by a mutation that must turn this test red.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
# #2110: the TypeScript router reads its server urls from the declarative catalogue rules (catalog.ts renders them).
TS="$ROOT/infra-api_cloudy-all-mcp/src/catalogue/catalogue.rules.json"
# #2110/#1874 (ec03c3b): the Go shadow no longer hardcodes its servers in catalog.go; it embeds a copy of the
# catalogue (router/catalogue.json, guarded byte-equal by its own tests), so that copy is what the Go side dials.
GO="$ROOT/infra-api_cloudy-all-go-mcp/src/code/router/catalogue.json"
HK="$ROOT/infra-net_hickory-dns/build.json"
IM="$ROOT/infra-api_cloud-infra-mcp/build.json"

check() { # ts go hickory -> prints problems, returns 1 if any
  python3 -I - "$1" "$2" "$3" "$IM" <<'PY'
import json, re, sys
ts, go, hk, im = (open(p).read() for p in sys.argv[1:5])
# The rules JSON is rendered into the catalog.ts line view: one line per server, mesh urls as mesh("host", port).
_srv = {k: v for k, v in json.loads(ts)["servers"].items() if k != "_doc"}
def _view(u):
    m = re.match(r"http://([a-z0-9-]+)\.mesh\.diegonmarcos\.com:(\d+)/mcp$", u)
    return f'mesh("{m.group(1)}", {m.group(2)})' if m else u
ts = "\n".join(f'name: "{n}", urls: [{", ".join(_view(u) for u in v["urls"])}]' for n, v in _srv.items())
# the Go side: its embedded catalogue.json rendered through the same line view
_gsrv = {k: v for k, v in json.loads(go)["servers"].items() if k != "_doc"}
go = "\n".join(f'name: "{n}", urls: [{", ".join(_view(u) for u in v.get("urls", []))}]' for n, v in _gsrv.items())
hk = json.loads(hk); im = json.loads(im)
port = im["ports"]["app"]
host_ip = "10.0.0.6"
rows = {r["name"]: r["value"] for r in hk["dns"]["records"]["mesh.diegonmarcos.com"] if r.get("type") == "A"}
bad = []
for n in ("cloudy-c3-mcp", "cloudy-android-mcp"):
    if rows.get(n) != host_ip: bad.append(f"hickory row {n} -> {rows.get(n)} (want {host_ip})")
want = {"cloudy-c3-mcp": [f'mesh("cloudy-c3-mcp", {port})'],
        "cloudy-android-mcp": [f"http://cloudy-android-mcp.mesh.diegonmarcos.com:{port}/mcp-android"]}
for label, text in (("catalog.ts", ts), ("catalog.go", go)):
    for n, needles in want.items():
        line = next((l for l in text.splitlines() if re.search(r'name:\s*"%s"|Name:\s*"%s"' % (n, n), l)), "")
        if not line: bad.append(f"{label}: no {n} entry"); continue
        for nd in needles:
            if nd not in line: bad.append(f"{label}: {n} lacks {nd}")
        if ":3110" in line or ", 3110)" in line: bad.append(f"{label}: {n} still dials 3110")
# 3. mesh name -> (backing service dir, ports key)
import os
root = os.path.dirname(os.path.dirname(sys.argv[4]))
backing = {"cloudy-cgc-pub-mcp": ("user-ai_cloud-cgc-pub-mcp", "app"),
           "cloud-me-cgc-pvt-mcp": ("user-ai_cloud-cgc-pub-mcp", "pvt"),
           "g-workspace-mcp": ("infra-api_google-workspace-mcp", "app"),
           "g-personal-mcp": ("infra-api_google-personal-mcp", "app"),
           "c3-services-mcp": ("infra-api_cloud-services-mcp", "app")}
for mn, (svc, key) in backing.items():
    b = json.load(open(os.path.join(root, svc, "build.json")))
    host = (b.get("deploy") or {}).get("host")
    if host != "oci-apps": bad.append(f"{svc} deploys on {host}, not oci-apps (10.0.0.6)")
    p = b["ports"][key]
    if rows.get(mn) != host_ip: bad.append(f"hickory row {mn} -> {rows.get(mn)} (want {host_ip})")
    for label, text in (("catalog.ts", ts), ("catalog.go", go)):
        if f'mesh("{mn}", {p})' not in text: bad.append(f"{label}: no mesh(\"{mn}\", {p}) dial")
for b in bad: print(b)
sys.exit(1 if bad else 0)
PY
}

fail=0
if out=$(check "$TS" "$GO" "$HK"); then echo "ok   router mesh names owned on 10.0.0.6 and both catalogs dial cloud-infra-mcp"; else echo "FAIL $out"; fail=1; fi

W="$(mktemp -d)"; trap 'rm -rf -- "$W"' EXIT
mut() { # name file sed
  local f="$W/$(basename "$2")"; sed -e "$3" "$2" > "$f"
  cmp -s "$2" "$f" && { echo "FAIL mutation '$1' did not apply"; fail=1; return; }
  local a="$TS" b="$GO" c="$HK"
  case "$2" in "$TS") a="$f";; "$GO") b="$f";; "$HK") c="$f";; esac
  if check "$a" "$b" "$c" >/dev/null; then echo "FAIL mutation '$1' NOT caught"; fail=1; else echo "ok   mutation '$1' caught"; fi
}
mut "c3 row removed"         "$HK" 's/"name": "cloudy-c3-mcp"/"name": "cloudy-c3-mcp-x"/'
mut "android row to the hub" "$HK" '/"name": "cloudy-android-mcp"/{n;n;s/10\.0\.0\.6/10.0.0.1/}'
mut "ts android back to 3110" "$TS" 's#cloudy-android-mcp.mesh.diegonmarcos.com:3100/mcp-android#cloudy-android-mcp.mesh.diegonmarcos.com:3110/mcp#'
mut "go android back to 3110" "$GO" 's#cloudy-android-mcp.mesh.diegonmarcos.com:3100/mcp-android#cloudy-android-mcp.mesh.diegonmarcos.com:3110/mcp#'
mut "ts c3 wrong port"       "$TS" 's#cloudy-c3-mcp.mesh.diegonmarcos.com:3100/mcp"#cloudy-c3-mcp.mesh.diegonmarcos.com:3101/mcp"#'
mut "cgc-pub row removed"     "$HK" 's/"name": "cloudy-cgc-pub-mcp"/"name": "cloudy-cgc-pub-mcp-x"/'
mut "cgc-pvt row to the hub"  "$HK" '/"name": "cloud-me-cgc-pvt-mcp"/{n;n;s/10\.0\.0\.6/10.0.0.1/}'
mut "workspace row removed"   "$HK" 's/"name": "g-workspace-mcp"/"name": "g-workspace-mcp-x"/'
mut "personal row to the hub" "$HK" '/"name": "g-personal-mcp"/{n;n;s/10\.0\.0\.6/10.0.0.1/}'
mut "services row removed"    "$HK" 's/"name": "c3-services-mcp"/"name": "c3-services-mcp-x"/'
mut "go workspace wrong port" "$GO" 's#g-workspace-mcp.mesh.diegonmarcos.com:3104#g-workspace-mcp.mesh.diegonmarcos.com:3106#'
mut "ts services wrong port"  "$TS" 's#c3-services-mcp.mesh.diegonmarcos.com:3101#c3-services-mcp.mesh.diegonmarcos.com:3100#'
exit $fail
