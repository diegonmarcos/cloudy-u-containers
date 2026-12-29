#!/usr/bin/env bash
# The vendored c3-hierarchy.json (cloudy-c3-api; cloud-infra-mcp reads it through a symlink) is a byte-equal copy of
# cloudy-u-android ac_cloud-c3/data/c3_hierarchy.json, pinned by sha256 in both testers. This writes the copy and the pins;
# --check writes nothing and exits 1 when the copy is not the source.
#   sync-c3-hierarchy.sh [--check] [SOURCE_FILE]     (no SOURCE_FILE: the source on cloudy-u-android main)
set -euo pipefail
cd "$(dirname "$0")/../.."
check=0
[ "${1:-}" = "--check" ] && { check=1; shift; }
src="${1:-}"
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
if [ -n "$src" ]; then cp "$src" "$tmp"
else python3 _shared/lint/cloud_ci_fetch.py https://raw.githubusercontent.com/diegonmarcos/cloudy-u-android/main/ac_cloud-c3/data/c3_hierarchy.json -o "$tmp"; fi
python3 -c 'import json,sys; json.load(open(sys.argv[1]))["sections"]' "$tmp"
dst=infra-api_cloudy-c3-api/src/code/shared/c3-hierarchy.json
if [ "$check" = 1 ]; then
  cmp -s "$tmp" "$dst" || { echo "::error::$dst is not ac_cloud-c3/data/c3_hierarchy.json: dispatch c3-hierarchy-sync.yml"; exit 1; }
  echo "c3-hierarchy.json is byte-equal to its source"
  exit 0
fi
cp "$tmp" "$dst"
sha=$(sha256sum "$dst" | cut -c1-64)
sed -i -E "s/^(const HIERARCHY_SHA256 = \")[0-9a-f]{64}\"/\1$sha\"/" infra-api_cloudy-c3-api/src/test-hierarchy.ts infra-api_cloud-infra-mcp/src/code/test-c3-tree.mts
