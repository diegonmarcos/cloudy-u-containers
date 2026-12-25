#!/usr/bin/env bash
# caddy-dist-refresh.sh — is the committed Caddyfile dist behind the fleet declarations it is generated from? (#2201)
#
# infra-sec_caddy and infra-sec_caddy-public render a Caddyfile from EVERY service declaration and every APK web target
# (cloudy-t-infra 1_cloud-configs/dist/build-caddy.json and build-caddy-edge.json). A change there (cloud-kg-store became a web target) reaches this
# repo with no commit of its own, so the committed dist/ went stale between renders (Ship stayed correct, since both are build.dist_volatile, but a
# committed dist is committed code and must not lag). The caddy-dist-refresh workflow runs this every 30 minutes; when the declarations differ from
# the last refreshed ones it renders both dists (render-dist, courier=false) and commits the marker `_shared/caddy-declarations.sha` with [skip ci].
#
#   usage: caddy-dist-refresh.sh decide [repo-dir]    prints  stale=true|false  and  sha=<combined sha256>   (exit 1 when the declarations cannot be read)
# Test hook: CADDY_DECL_A / CADDY_DECL_B point at local files instead of the t-infra URLs.
set -euo pipefail
cmd=${1:-decide}; repo=${2:-.}
BASE=${CADDY_DECL_BASE:-https://raw.githubusercontent.com/diegonmarcos/cloudy-t-infra/main/1_cloud-configs/dist}
fetch() { # fetch <local-override> <name>
  if [ -n "$1" ]; then cat "$1"; else python3 "$(dirname "$0")/lint/cloud_ci_fetch.py" "$BASE/$2"; fi
}
case "$cmd" in
  decide)
    a=$(fetch "${CADDY_DECL_A:-}" build-caddy.json) || { echo "cannot read build-caddy.json" >&2; exit 1; }
    b=$(fetch "${CADDY_DECL_B:-}" build-caddy-edge.json) || { echo "cannot read build-caddy-edge.json" >&2; exit 1; }
    [ -n "$a" ] && [ -n "$b" ] || { echo "an empty declaration file: refusing to decide" >&2; exit 1; }
    sha=$(printf '%s\n%s\n' "$a" "$b" | sha256sum | cut -d' ' -f1)
    last=$(cat "$repo/_shared/caddy-declarations.sha" 2>/dev/null || true)
    if [ "$sha" = "$last" ]; then echo "stale=false"; else echo "stale=true"; fi
    echo "sha=$sha"
    ;;
  *) echo "usage: $0 decide [repo-dir]" >&2; exit 2;;
esac
