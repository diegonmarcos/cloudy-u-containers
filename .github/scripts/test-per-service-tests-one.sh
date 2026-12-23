#!/usr/bin/env bash
# #2221: the one-service tester run sets up every tool action the full per-service-tests run sets up; a missing one (nix-instantiate) turned a
# selected tester red on main for a reason unrelated to the service.
set -euo pipefail
w="$(cd "$(dirname "${BASH_SOURCE[0]}")/../workflows" && pwd)"
tools() { grep -oE '^\s*- uses: [^ #]+' "$1" | awk '{print $3}' | grep -E '^(actions/setup-|cachix/)' | sort -u; }
missing() { comm -23 <(tools "$w/per-service-tests.yml") <(tools "$1"); }
[ -n "$(tools "$w/per-service-tests.yml")" ] || { echo "FAIL: no tool actions read from the full workflow"; exit 1; }
m="$(missing "$w/per-service-tests-one.yml")"
[ -z "$m" ] || { echo "FAIL: per-service-tests-one does not set up: $m"; exit 1; }
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
grep -v 'cachix/install-nix-action' "$w/per-service-tests-one.yml" > "$tmp"
[ -n "$(missing "$tmp")" ] || { echo "FAIL: a workflow without nix passes the guard"; exit 1; }
echo "ok - per-service-tests-one sets up every tool of the full run"
