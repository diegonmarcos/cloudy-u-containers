#!/usr/bin/env bash
# Test of the alert-channels drift check (job alert-catalogue of .github/workflows/build-json-links-guard.yml): on a throwaway copy of the
# generator and its inputs, `gen-alert-channels.ts --check` passes right after a generation and exits 1 once the
# committed file or any kind of input differs, or when the cloudy-t-infra inputs are missing.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
code=infra-api_cloudy-c3-api/src/code
mkdir -p "$tmp/$code/api" "$tmp/$code/shared" "$tmp/infra-obs_ntfy/src"
cp "$repo/$code/gen-alert-channels.ts" "$tmp/$code/"
cp -r "$repo/$code/shared/libs" "$tmp/$code/shared/"
cp "$repo/$code/api/declared-apks.json" "$tmp/$code/api/"
[ -f "$repo/$code/package.json" ] && cp "$repo/$code/package.json" "$tmp/$code/"
for f in "$repo"/*/build.json; do d="$tmp/$(basename "$(dirname "$f")")"; mkdir -p "$d"; cp -L "$f" "$d/build.json"; done
cp -L "$repo/infra-obs_ntfy/src/build-notify.json" "$tmp/infra-obs_ntfy/src/"
cp -L "$repo/infra-api_cloudy-c3-api/src/_cloud-data-consolidated.json" "$tmp/infra-api_cloudy-c3-api/src/"

gen() { node "$tmp/$code/gen-alert-channels.ts" "$@"; }
stale() {
  if out="$(gen --check 2>&1)"; then echo "FAIL: $1 was not reported"; exit 1; fi
  case "$out" in *"is stale"*) echo "ok - $1 fails the check";; *) echo "FAIL: $1: $out"; exit 1;; esac
}
out="$tmp/$code/api/alert-channels.json"

gen >/dev/null
gen --check >/dev/null
echo "ok - a fresh generation passes"
cp "$out" "$tmp/good.json"

echo " " >> "$out"
stale "an edited catalogue"
cp "$tmp/good.json" "$out"

mkdir -p "$tmp/zz-drift-probe"
echo '{"name":"zz-drift-probe","proxy":{"primary":{"domain":"zz-drift-probe.diegonmarcos.com"}}}' > "$tmp/zz-drift-probe/build.json"
stale "a new service without regeneration"
rm -r "$tmp/zz-drift-probe"

mv "$tmp/infra-obs_ntfy/src/build-notify.json" "$tmp/notify.json"
stale "a missing cloudy-t-infra input"
