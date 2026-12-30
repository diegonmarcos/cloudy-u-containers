#!/usr/bin/env bash
# Guard on the RENDERED hub and edge Caddyfiles (committed dist, or CADDYFILE / EDGE_CADDYFILE):
#  1. #1215 an `error` answer drops the site's deferred header block, so every error route (the hub's
#     named edge_error_pages, each edge handle_errors) sets Strict-Transport-Security itself.
#  2. A mesh-only container web target (APK web.kind container: Code, Vault, ...) is proxied bare on the
#     mesh (no fleet-bearer / Authelia branch in front of the app's own API), stays redirected off-mesh,
#     and its ACME path never reaches the upstream.
#  3. The edge never speaks plain HTTP to the hub's TLS port (the WKD handle was answered 400).
# Mutants of each rule must fail (the checker is run against them).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HUB="${CADDYFILE:-$HERE/../../dist/configs/Caddyfile}"
EDGE="${EDGE_CADDYFILE:-$HERE/../../../infra-sec_caddy-public/dist/configs/Caddyfile}"
python3 -I - "$HUB" "$EDGE" <<'PY'
import re, sys
hub, edge = (open(p).read() for p in sys.argv[1:3])
STS = re.compile(r'^\s*header Strict-Transport-Security "max-age=(\d+)', re.M)


def sites(text):
    """(comment line above, site block) of every top-level site."""
    return [(m.group(1) or "", m.group(2)) for m in
            re.finditer(r'^(?:  # ([^\n]*)\n)?  ([a-z0-9][^\n]*\{\n.*?^  \}$)', text, re.M | re.S)]


def check(hub, edge):
    bad = []
    m = re.search(r'^  &\(edge_error_pages\) \{\n.*?^  \}$', hub, re.M | re.S)
    s = STS.search(m.group(0)) if m else None
    if not s or int(s.group(1)) < 31536000:
        bad.append("hub: edge_error_pages does not set HSTS")
    errs = re.findall(r'handle_errors \{\n(.*?)@geo_html', edge, re.S)
    if not errs or len(errs) != edge.count("handle_errors {") or not all(STS.search(e) for e in errs):
        bad.append("edge: a handle_errors block does not set HSTS")
    targets = {}
    for comment, block in sites(hub):
        if re.match(r'APK \S+: web target container ', comment) and "redir @ea_offmesh " in block:
            targets[block.split(" ", 1)[0]] = block
    for need in ("cloud-code.diegonmarcos.com", "cloud-vault.diegonmarcos.com"):
        if need not in targets:
            bad.append(f"hub: {need} is not a mesh-only web target site")
    for h, b in targets.items():
        if "forward_auth" in b or "@bearer" in b or "import edge_auth" in b:
            bad.append(f"hub: {h} keeps a fleet-bearer / Authelia gate in front of its own API on the mesh")
        if not re.search(r'not remote_ip 10\.0\.0\.0/24 fd0c:1d00::/64\n', b):
            bad.append(f"hub: {h} lost the off-mesh redirect matcher")
        if not re.search(r'handle /\.well-known/acme-challenge/\* \{\n\s*respond 404\n.*?handle \{\n\s*reverse_proxy ', b, re.S):
            bad.append(f"hub: {h} lets the exempt ACME path reach the upstream")
    if re.search(r'reverse_proxy 10\.1\.0\.\d+:443\b', edge):
        bad.append("edge: plain HTTP to the hub's TLS port")
    return bad


problems = check(hub, edge)
for p in problems:
    print("FAIL " + p)
if problems:
    sys.exit(1)


def mutate(text, old, new):
    assert old in text, "mutant anchor missing: " + old
    return text.replace(old, new, 1)


at = hub.index("  cloud-vault.diegonmarcos.com {")
mutants = [
    ("hub error route without HSTS", STS.sub("", hub), edge),
    ("edge error route without HSTS", hub, STS.sub("", edge)),
    ("gate back on a mesh web target", hub[:at] + mutate(hub[at:], "reverse_proxy ", "forward_auth x\n  reverse_proxy "), edge),
    ("ACME path reaching the upstream", hub[:at] + mutate(hub[at:], "respond 404", "reverse_proxy x"), edge),
    ("plain HTTP to the hub", hub, mutate(edge, "reverse_proxy https://10.1.0.", "reverse_proxy 10.1.0.")),
]
for name, h, e in mutants:
    if not check(h, e):
        print("FAIL mutant passed: " + name)
        sys.exit(1)
print(f"ok: error routes set HSTS; mesh web targets bare on the mesh and redirected off it; edge to hub is TLS; {len(mutants)} mutants red")
PY
