#!/usr/bin/env bash
# Guard for ticket #1102 (geo-fence): the public edge serves only the countries declared in
# _shared/geo-fence.json, mesh sources and declared-global hosts are exempt, and the render
# stays inside the edge container's memory limit.
#
# Static checks   : JSON shape, allow-list sanity, Dockerfile pins == JSON pins, render shape
#                   (every fenced site imports geo_fence, global hosts do not, no trusted-proxy
#                   override in the production config).
# Behaviour checks: a real Caddy (built with the same plugins as the image) loads the rendered
#                   edge Caddyfile (validate), then a throwaway instance built from the rendered
#                   (geo_fence) + handle_errors text answers requests whose client IP is forced
#                   through X-Forwarded-For (test instance only; the production config has no
#                   trusted proxies, which a static check asserts).
# Page checks     : the 403 page (#2401) equals a fresh render of src/geo-page/gen.py, links linktree and
#                   stays under its size budget; served, its CSS is intact, the live fields are filled
#                   in and markup in the request is not echoed.
# Mutation proofs : a country added to allowed_countries without regenerating the page goes red; an allow-list without US must deny a US address; removing `order error first`
#                   must be caught by the static check.
# Env: CADDY (caddy built with the image plugins), GEO_DB_FILE (the pinned .mmdb),
#      EDGE_JSON (build-caddy-edge.json) or EDGE_CADDYFILE (an already rendered Caddyfile),
#      GEO_SHOT (optional directory: phone screenshot of the served page; needs python playwright).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
J="$ROOT/_shared/geo-fence.json"
SRC="$ROOT/infra-sec_caddy-public/src"
W="$(mktemp -d)"; trap 'kill $(cat "$W/pid" 2>/dev/null) 2>/dev/null || true; rm -rf "$W"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
ok() { echo "ok: $*"; }
command -v jq >/dev/null && command -v python3 >/dev/null || fail "jq and python3 are required"

# 1. declaration sanity
python3 - "$J" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1]))
a = d["allowed_countries"]
assert all(re.fullmatch(r"[A-Z]{2}", c) for c in a), "country codes must be ISO alpha-2 upper case"
assert len(a) == len(set(a)), "duplicate country"
for c in "US GB CH DE FR ES IT NL SE NO PL UA".split():
    assert c in a, c + " must be allowed"
for c in "RU BY CN KP IR TR GE AM AZ".split():
    assert c not in a, c + " must not be allowed"
assert re.fullmatch(r"[0-9a-f]{64}", d["db"]["sha256"]), "db.sha256"
assert d["db"]["url"].startswith("https://"), "db.url"
for c in ("10.0.0.0/24", "10.1.0.0/24", "127.0.0.0/8"):
    assert c in d["exempt_cidrs"], c + " must be exempt"
# every declared mesh subnet, IPv4 and IPv6, bypasses the country check (a phone on wg-public
# over IPv6 was fenced because fd0c:1d01::/64 was missing, 2026-12-25)
import os
mp = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), "mesh-peers.mirror.json")
meshes = json.load(open(mp))["meshes"]
for name, m in meshes.items():
    for k in ("subnet", "subnet_v6"):
        if m.get(k):
            assert m[k] in d["exempt_cidrs"], name + " " + k + " " + m[k] + " must be exempt"
for h in ("auth.diegonmarcos.com", "account.diegonmarcos.com", "mcp.diegonmarcos.com", "c3-pvt.diegonmarcos.com"):
    assert h not in d["global_hosts"], h + " must be fenced"
PY
ok "declaration is well formed"

# 2. Dockerfile pins equal the declaration
URL="$(jq -r .db.url "$J")"; SHA="$(jq -r .db.sha256 "$J")"; MOD="$(jq -r .db.module "$J")"
DF="$SRC/code/Dockerfile"
grep -qF "ARG GEOIP_URL=$URL" "$DF" || fail "Dockerfile GEOIP_URL differs from geo-fence.json db.url"
grep -qF "ARG GEOIP_SHA256=$SHA" "$DF" || fail "Dockerfile GEOIP_SHA256 differs from geo-fence.json db.sha256"
grep -qF -- "--with $MOD" "$DF" || fail "Dockerfile does not build the module $MOD"
grep -q 'sha256sum -c' "$DF" || fail "Dockerfile does not verify the database checksum"
ok "Dockerfile pins equal the declaration"

# 2b. the 403 page is generated from the declarations (#2401)
GEN="$SRC/geo-page/gen.py"; PAGE="$SRC/snippets/geo-restricted.html.tpl"
python3 -I "$GEN" --check || fail "region page is not a fresh render of the declarations"
jq '.allowed_countries += ["CA"]' "$J" > "$W/fence.mut.json"
if python3 -I "$GEN" --check --fence "$W/fence.mut.json" > "$W/gen.mut" 2>&1; then fail "mutation (country added, page not regenerated) was not detected"; fi
grep -q '^STALE:' "$W/gen.mut" || { cat "$W/gen.mut"; fail "mutation (country added) failed for another reason"; }
ok "region page is current; mutation (country added without regenerating) is detected"
grep -q 'href="https://linktree.diegonmarcos.com"' "$PAGE" || fail "region page does not link linktree"
# the page is inlined once per site block, so it counts several times against the adapted-config budget
PB=$(wc -c < "$PAGE"); [ "$PB" -le 24576 ] || fail "region page is $PB bytes (budget 24576)"
ok "region page links linktree and is $PB bytes"

# 3. render the edge Caddyfile
if [ -n "${EDGE_CADDYFILE:-}" ]; then cp "$EDGE_CADDYFILE" "$W/Caddyfile"; else
  : "${EDGE_JSON:?set EDGE_JSON or EDGE_CADDYFILE}"
  nix --extra-experimental-features 'nix-command flakes' eval --impure --raw --expr \
    "let lib=((builtins.getFlake \"github:NixOS/nixpkgs/nixos-24.11\").lib); caddyPublic=builtins.fromJSON (builtins.readFile $EDGE_JSON); in import $SRC/caddyfile-public.nix { inherit lib caddyPublic; }" > "$W/Caddyfile"
fi
[ -s "$W/Caddyfile" ] || fail "empty render"

# 4. render shape
python3 - "$W/Caddyfile" "$J" <<'PY' || exit 1
import json, re, sys
t = open(sys.argv[1]).read(); d = json.load(open(sys.argv[2]))
def fail(m): print("FAIL: " + m); sys.exit(1)
gm = re.search(r"\(geo_fence\) \{.*?\n  \}", t, re.S)
if not gm or "client_ip" not in gm.group(0) or "remote_ip" in gm.group(0): fail("geo_fence must exempt by client_ip (the address the country matcher uses), not remote_ip")
if not re.search(r"^\s*order error first$", t, re.M): fail("globals lack `order error first` (geo check would run after forward_auth)")
if "(geo_fence) {" not in t: fail("no (geo_fence) snippet")
if re.search(r"trusted_proxies|client_ip_headers", t): fail("production config must not trust forwarded client IPs")
want = " ".join(d["allowed_countries"])
if ("allow_countries " + want) not in t: fail("rendered allow list differs from geo-fence.json")
if "db_path " + d["db"]["file"] not in t: fail("rendered db_path differs from geo-fence.json")
sites = re.findall(r"^(\S[^\n{]*[^\s{]) \{\n(.*?)^\}$", t, re.M | re.S)
sites = [(a, b) for a, b in sites if re.fullmatch(r"[a-z0-9.*-]+(, [a-z0-9.*-]+)*", a) and "." in a]
if len(sites) < 8: fail("found only %d site blocks, parser is wrong" % len(sites))
fenced = []
for addr, body in sites:
    names = [n.strip() for n in addr.split(",")]
    allglobal = all(n in d["global_hosts"] for n in names)
    has = "import geo_fence" in body
    if allglobal and has: fail(addr + " is declared global but imports geo_fence")
    if not allglobal and not has: fail(addr + " is not declared global but lacks geo_fence")
    if not allglobal: fenced.append(addr)
for e in d["edge_terminated"]:
    h = e["host"]
    if not re.search(r"@public tls sni [^\n]*\b" + re.escape(h) + r"\b", t): fail(h + " is edge-terminated but missing from the layer4 @public SNI list")
    if h in d["global_hosts"]: fail(h + " cannot be both edge-terminated (fenced) and global")
for h in ("auth.diegonmarcos.com", "mcp.diegonmarcos.com", "c3-pvt.diegonmarcos.com"):
    if not any(h in a for a in fenced): fail(h + " is not fenced")
print("ok: %d sites, fenced: %s" % (len(sites), "; ".join(fenced)))
PY

# 5-8 need a Caddy with the image plugins and the pinned database
if [ -z "${CADDY:-}" ] || [ -z "${GEO_DB_FILE:-}" ]; then echo "SKIP: behaviour checks (CADDY / GEO_DB_FILE not set)"; echo "ok: geo-fence static guard"; exit 0; fi
[ "$(sha256sum "$GEO_DB_FILE" | cut -d' ' -f1)" != "" ] || fail "database unreadable"
"$CADDY" list-modules | grep -q 'http.matchers.maxmind_geolocation' || fail "CADDY lacks the geolocation module"

# 5. the full rendered edge config loads with the real modules, and stays small
mkdir -p "$W/log" "$W/xdg"
sed -e "s#/var/log/caddy#$W/log#g" -e "s#db_path [^ ]*#db_path $GEO_DB_FILE#" "$W/Caddyfile" > "$W/edge.caddyfile"
XDG_DATA_HOME="$W/xdg" XDG_CONFIG_HOME="$W/xdg" CF_API_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "$CADDY" adapt --config "$W/edge.caddyfile" --adapter caddyfile > "$W/edge.json" 2> "$W/adapt.err" || { cat "$W/adapt.err"; fail "edge Caddyfile does not adapt"; }
BYTES=$(wc -c < "$W/edge.json"); [ "$BYTES" -le 1500000 ] || fail "adapted edge config is $BYTES bytes (budget 1500000)"
XDG_DATA_HOME="$W/xdg" XDG_CONFIG_HOME="$W/xdg" CF_API_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "$CADDY" validate --config "$W/edge.caddyfile" --adapter caddyfile > "$W/val.out" 2>&1 || { tail -20 "$W/val.out"; fail "edge Caddyfile does not validate"; }
ok "edge Caddyfile adapts ($BYTES bytes) and validates with the image modules"

# 6. behaviour on a throwaway instance (forced client IP via X-Forwarded-For, test config only)
python3 - "$W/Caddyfile" "$W/snip.txt" "$W/herr.txt" <<'PY'
import sys
t = open(sys.argv[1]).read()
def block(start):
    i = t.index(start); k = t.index("{", i); d = 0
    for j in range(k, len(t)):
        d += (t[j] == "{") - (t[j] == "}")
        if d == 0: return t[i:j+1]
open(sys.argv[2], "w").write(block("(geo_fence) {"))
open(sys.argv[3], "w").write(block("handle_errors {"))
PY
run_case() { # run_case <allow-mutation: none|no_us> -> starts instance on :18080
  local snip="$W/snip.$1"
  if [ "$1" = no_us ]; then sed -E 's/ US( |$)/ /' "$W/snip.txt" > "$snip"; else cp "$W/snip.txt" "$snip"; fi
  sed -i "s#db_path [^ ]*#db_path $GEO_DB_FILE#" "$snip"
  { printf '{\n  admin off\n  auto_https off\n  order respond before handle\n  order error first\n  servers {\n    trusted_proxies static 127.0.0.1/32\n    client_ip_headers X-Forwarded-For\n  }\n}\n'
    cat "$snip"; printf '\n:18080 {\n  import geo_fence\n  respond "served" 200\n'; cat "$W/herr.txt"; printf '\n}\n'; } > "$W/test.$1.caddyfile"
  "$CADDY" run --config "$W/test.$1.caddyfile" --adapter caddyfile > "$W/run.$1.log" 2>&1 & echo $! > "$W/pid"
  for _ in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:18080/ 2>/dev/null && break; sleep 0.2; done
}
probe() { # probe <ip> [accept] -> "code|content-type|body-prefix"
  local a=(); [ -n "${2:-}" ] && a=(-H "Accept: $2")
  curl -s -o "$W/body" -w '%{http_code}|%{content_type}|' -H "X-Forwarded-For: $1" "${a[@]}" http://127.0.0.1:18080/ ; head -c 40 "$W/body" | tr -d '\n'
}
expect() { # expect <ip> <code> <label> [accept]
  local got; got="$(probe "$1" "${4:-}")"
  case "$got" in "$2|"*) ok "$3 ($1 -> $2)";; *) tail -5 "$W/run.none.log" 2>/dev/null; fail "$3: $1 expected $2, got $got";; esac
}
run_case none
expect 8.8.8.8 200 "US allowed"
expect 193.0.14.129 200 "NL allowed"
expect 2001:67c:2e8:22::c100:68b 200 "NL over IPv6 allowed"
expect 2a02:6b8::2:242 403 "RU over IPv6 denied"
expect 77.88.8.8 403 "RU denied"
expect 114.114.114.114 403 "CN denied"
expect 203.0.113.9 403 "unplaceable public address denied (fail closed)"
expect 10.0.0.5 200 "mesh 10.0.0.0/24 exempt"
expect 10.1.0.2 200 "wg-public 10.1.0.0/24 exempt"
H="$(probe 77.88.8.8 'text/html,application/xhtml+xml')"
case "$H" in "403|text/html"*"<!doctype html>"*) ok "denied HTML client gets the explanation page";; *) fail "HTML denial page wrong: $H";; esac
grep -q 'from <b>Europe</b> and the <b>United States</b>' "$W/body" || fail "denial page lacks the explanation"
[ "$(sed -n '/^<style>$/,/^<\/style>$/p' "$W/body")" = "$(sed -n '/^<style>$/,/^<\/style>$/p' "$PAGE")" ] && grep -q '^</style>$' "$W/body" || fail "served CSS differs from the page (braces eaten by placeholder replacement)"
grep -qF '<span class="v">77.88.8.8</span>' "$W/body" || fail "client IP is not filled in"
grep -qE '<span class="v">[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9:]{8} GMT</span>' "$W/body" || fail "check time is not filled in"
if grep -qE '\{(http\.|client_ip|geo_uri|time\.)' "$W/body"; then fail "an unreplaced placeholder is left in the page"; fi
curl -sg -o "$W/body" -H 'X-Forwarded-For: 77.88.8.8' -H 'Accept: text/html' 'http://127.0.0.1:18080/some/page?a=1' || fail "request failed"
grep -qF 'id="req-url">https://127.0.0.1/some/page?a=1</span>' "$W/body" || fail "requested host and URI are not filled in"
curl -sg -o "$W/body" -H 'X-Forwarded-For: 77.88.8.8' -H 'Accept: text/html' 'http://127.0.0.1:18080/?q=<img/onerror=x>{env.HOME}' || fail "request failed"
grep -qF 'id="req-url">https://127.0.0.1/?q=</span>' "$W/body" || fail "unsafe URI is not cut before the first unsafe character"
if grep -q '<img' "$W/body"; then fail "markup from the request is echoed into the page"; fi
ok "served page: CSS intact, client IP, time and URL filled in, markup not echoed"
if [ -n "${GEO_SHOT:-}" ]; then
  mkdir -p "$GEO_SHOT"
  python3 - "$GEO_SHOT" <<'PY' || fail "screenshot of the served page"
import sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 412, "height": 915}, extra_http_headers={"X-Forwarded-For": "77.88.8.8"})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    r = pg.goto("http://127.0.0.1:18080/")
    assert r.status == 403 and not errors, (r.status, errors)
    assert pg.evaluate("getComputedStyle(document.body).backgroundColor") == "rgb(10, 10, 15)", "CSS not applied"
    assert pg.evaluate("document.documentElement.scrollWidth") <= 412, "page overflows a phone"
    pg.screenshot(path=sys.argv[1] + "/geo-403-phone.png")
    pg.screenshot(path=sys.argv[1] + "/geo-403-phone-full.png", full_page=True)
    b.close()
PY
  ok "phone screenshot written"
fi
A="$(probe 77.88.8.8 'application/json')"
case "$A" in "403|"*"Forbidden") ok "denied API client gets a plain 403";; *) fail "API denial wrong: $A";; esac
RC="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/)"; [ "$RC" = 200 ] || fail "loopback without a forwarded address must be exempt, got $RC"
ok "loopback exempt"
kill "$(cat "$W/pid")"; wait 2>/dev/null || true

# 7. mutation: an allow list without US must deny a US address
run_case no_us
G="$(probe 8.8.8.8)"; case "$G" in 403\|*) ok "mutation (US removed from the allow list) is detected: 8.8.8.8 -> 403";; *) fail "mutation not detected: $G";; esac
kill "$(cat "$W/pid")"; wait 2>/dev/null || true

# 8. mutation: dropping `order error first` must be caught by the static check
sed '/^\s*order error first$/d' "$W/Caddyfile" > "$W/mut.Caddyfile"
if EDGE_CADDYFILE="$W/mut.Caddyfile" bash "$0" >/dev/null 2>&1; then fail "mutation (order error first removed) was not detected"; fi
ok "mutation (order error first removed) is detected"
echo "ok: geo-fence guard"
