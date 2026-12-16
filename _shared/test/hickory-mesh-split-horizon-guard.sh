#!/usr/bin/env bash
# Guard (#1071): the mesh resolver (hickory, 10.0.0.1) must answer the mail hosts
# with a MESH address. A phone on WireGuard that resolves jmap./mails. to the
# public edge reaches Caddy through the public relay (src 10.1.0.1) and gets the
# edge gate's 401 instead of Stalwart. Wildcard * must be mesh, and no explicit
# record may point jmap/mails/mail/imap at a non-mesh address.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
zone="${HICKORY_ZONE:-$root/infra-net_hickory-dns/dist/configs/zones/diegonmarcos.com.zone}"
[ -f "$zone" ] || { echo "FAIL: $zone missing"; exit 1; }
bad=0
# #2124: "the mesh address" is the Caddy host's wg0 address, declared in infra-net_hickory-dns build.json
# dns.caddy_wg_ipv6 (fd0c:1d00::N <-> 10.0.0.N): 10.0.0.1 while Caddy lived on gcp-proxy, 10.0.0.6 since it
# moved to oci-apps. Still exact and still a mesh address; only the literal became the declaration.
v6="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["dns"]["caddy_wg_ipv6"])' "$root/infra-net_hickory-dns/build.json")"
case "$v6" in fd0c:1d00::[0-9]*) ;; *) echo "FAIL: dns.caddy_wg_ipv6 '$v6' is not a wg0 mesh address"; exit 1 ;; esac
v4="10.0.0.${v6##*::}"
v4re="$(printf '%s' "$v4" | sed 's/\./\\./g')"
grep -Eq "^\*[[:space:]]+IN[[:space:]]+A[[:space:]]+$v4re[[:space:]]*$" "$zone" \
  || { echo "FAIL: wildcard A is not the mesh address $v4"; bad=1; }
grep -Eq "^\*[[:space:]]+IN[[:space:]]+AAAA[[:space:]]+$v6[[:space:]]*$" "$zone" \
  || { echo "FAIL: wildcard AAAA is not the mesh address $v6"; bad=1; }
for h in jmap mails mail imap; do
  while read -r _ _ type value; do
    case "$type:$value" in
      A:10.0.0.*|AAAA:fd0c:1d00::*) ;;
      *) echo "FAIL: $h record '$type $value' is not a mesh address"; bad=1 ;;
    esac
  done < <(grep -E "^$h[[:space:]]+IN[[:space:]]" "$zone" || true)
done
# #1123: the fleet-only mesh namespace <container>.mesh.diegonmarcos.com must be its own zone,
# wildcarded to the mesh hub, so it never falls through to public DNS.
mz="${HICKORY_MESH_ZONE:-$root/infra-net_hickory-dns/dist/configs/zones/mesh.diegonmarcos.com.zone}"
if [ -f "$mz" ]; then
  grep -Eq "^\*[[:space:]]+IN[[:space:]]+A[[:space:]]+$v4re[[:space:]]*$" "$mz" \
    || { echo "FAIL: mesh.diegonmarcos.com wildcard A is not the mesh address $v4"; bad=1; }
  grep -q 'zone = "mesh.diegonmarcos.com"' "$(dirname "$mz")/../named.toml" \
    || { echo "FAIL: named.toml does not serve zone mesh.diegonmarcos.com"; bad=1; }
else
  echo "FAIL: $mz missing (#1123 stage a)"; bad=1
fi
[ "$bad" = 0 ] || exit 1
echo "hickory mesh split-horizon guard: ok"
