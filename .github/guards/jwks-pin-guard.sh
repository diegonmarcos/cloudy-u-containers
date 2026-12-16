#!/usr/bin/env bash
# #1872: introspect-proxy (Python) and introspect-proxy-go run host-net, so
# they cannot resolve the authelia container by name and fetch the JWKS from
# Authelia's auth-net bridge IP. That IP is only stable because authelia pins
# networks.auth-net.ipv4_address in its compose. If the two drift (authelia
# re-addressed, or a JWKS_URL edited), every Bearer validation at the edge
# fails. Every JWKS_URL host in both introspect proxies must equal authelia's
# pinned auth-net address. Mutation: a copy with a different JWKS host is red.
#
# #2124: the address is declared once in infra-sec_authelia/build.json auth_net (it moved with the hub
# Caddy from gcp-proxy 172.18.0.0/16 to oci-apps 172.16.101.0/24). The pin is read from there and the
# composes must take it from the declaration (authelia: ipv4_address = buildJson.auth_net.authelia_ip;
# introspect: JWKS_URL = buildJson.authelia_jwks_url), so a literal re-typed in a compose is red too.
# A compose that still carries a quoted literal is checked the old way (the literal must equal the pin).
set -euo pipefail
ROOT="${REPO_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
check() { # $1 authelia dir, rest: introspect dirs (each holds build.json + src/compose.nix)
  local a="$1"; shift
  local pin rc=0 d h ac
  pin="$(jq -r '.auth_net.authelia_ip // empty' "$a/build.json" 2>/dev/null)"
  ac="$a/src/compose.nix"
  if [ -n "$pin" ]; then
    awk '/^    authelia = \{/{f=1} f&&/networks\.auth-net\.ipv4_address/{print; exit}' "$ac" | grep -q 'buildJson\.auth_net\.authelia_ip' \
      || { echo "RED $ac: authelia's auth-net ipv4_address is not taken from build.json auth_net.authelia_ip"; return 1; }
    [ "$(jq -r '.containers.app.bind_host // empty' "$a/build.json")" = "$pin" ] \
      || { echo "RED $a/build.json: containers.app.bind_host (the derived Caddy upstream) != auth_net.authelia_ip $pin"; rc=1; }
  else
    pin="$(awk '/^    authelia = \{/{f=1} f&&/networks\.auth-net\.ipv4_address/{match($0,/"[0-9.]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$ac")"
  fi
  [ -n "$pin" ] || { echo "RED $ac: authelia has no pinned auth-net ipv4_address"; return 1; }
  for d in "$@"; do
    if grep -qE 'JWKS_URL *= *buildJson\.authelia_jwks_url;' "$d/src/compose.nix"; then
      h="$(jq -r '.authelia_jwks_url // empty' "$d/build.json" | grep -oE '^http://[0-9.]+:9091/' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+')" || h=""
      [ -n "$h" ] || { echo "RED $d/build.json: authelia_jwks_url is not http://<ip>:9091/..."; rc=1; continue; }
    else
      h="$(grep -oE 'JWKS_URL *= *"http://[0-9.]+:9091/' "$d/src/compose.nix" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | sort -u)" || h=""
      [ -n "$h" ] || { echo "RED $d/src/compose.nix: no JWKS_URL on an IP"; rc=1; continue; }
    fi
    [ "$h" = "$pin" ] || { echo "RED $d: JWKS_URL host $h != authelia auth-net pin $pin"; rc=1; }
  done
  return $rc
}
A="$ROOT/infra-sec_authelia"
P="$ROOT/infra-sec_introspect-proxy"
G="$ROOT/infra-sec_introspect-proxy-go"
check "$A" "$P" "$G"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cpdir() { mkdir -p "$T/$2/src"; cp "$1/build.json" "$T/$2/"; cp "$1/src/compose.nix" "$T/$2/src/"; }
cpdir "$A" a; cpdir "$P" p; cpdir "$G" g
# mutation 1: the Go proxy's JWKS host drifts from the pin
cpdir "$G" g1; jq '.authelia_jwks_url |= sub("http://[0-9.]+:"; "http://172.16.101.9:")' "$G/build.json" > "$T/g1/build.json"
if check "$T/a" "$T/p" "$T/g1" >/dev/null; then echo "RED mutation: drifted JWKS host not caught"; exit 1; fi
# mutation 2: authelia unpinned
cpdir "$A" a2; sed '/networks\.auth-net\.ipv4_address/d' "$A/src/compose.nix" > "$T/a2/src/compose.nix"
if check "$T/a2" "$T/p" "$T/g" >/dev/null; then echo "RED mutation: unpinned authelia not caught"; exit 1; fi
# mutation 3 (#2124): a literal JWKS_URL re-typed in a compose instead of the declaration, on another IP
cpdir "$P" p3; sed 's#JWKS_URL *= *buildJson\.authelia_jwks_url;#JWKS_URL       = "http://172.18.0.3:9091/jwks.json";#' "$P/src/compose.nix" > "$T/p3/src/compose.nix"
if check "$T/a" "$T/p3" "$T/g" >/dev/null; then echo "RED mutation: literal JWKS_URL on a stale IP not caught"; exit 1; fi
# mutation 4 (#2124): Caddy's derived upstream (containers.app.bind_host) drifts from the pin
cpdir "$A" a4; jq '.containers.app.bind_host = "172.16.101.7"' "$A/build.json" > "$T/a4/build.json"
if check "$T/a4" "$T/p" "$T/g" >/dev/null; then echo "RED mutation: Caddy upstream off the pin not caught"; exit 1; fi
echo "OK JWKS_URL in both introspect proxies matches authelia's pinned auth-net IP; mutations caught"
