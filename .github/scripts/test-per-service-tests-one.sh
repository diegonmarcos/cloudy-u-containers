#!/usr/bin/env bash
# #2221: every workflow that runs the tester runner installs nix (testers evaluate compose.nix and fail without nix-instantiate), and the
# one-service run sets up every tool action the full run sets up.
set -euo pipefail
w="$(cd "$(dirname "${BASH_SOURCE[0]}")/../workflows" && pwd)"
tools() { grep -oE '^\s*- uses: [^ #]+' "$1" | awk '{print $3}' | grep -E '^(actions/setup-|cachix/)' | sort -u; }
check() { # check <workflows dir>: prints what is missing
  local f
  for f in $(grep -lE '^[^#]*run-service-tests\.sh' "$1"/*.yml); do
    tools "$f" | grep -q '^cachix/install-nix-action@' || echo "$(basename "$f"): no install-nix step"
  done
  comm -23 <(tools "$1/per-service-tests.yml") <(tools "$1/per-service-tests-one.yml") | sed 's/^/per-service-tests-one.yml: does not set up /'
}
[ "$(grep -lE '^[^#]*run-service-tests\.sh' "$w"/*.yml | wc -l)" -ge 3 ] || { echo "FAIL: fewer than 3 workflows run the tester runner: the guard reads nothing"; exit 1; }
m="$(check "$w")"; [ -z "$m" ] || { echo "FAIL: $m"; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
for victim in "$w"/per-service-tests.yml "$w"/per-service-tests-one.yml "$w"/go-shadow-parity-daily.yml; do
  cp "$w"/*.yml "$tmp/"
  grep -v 'cachix/install-nix-action' "$victim" > "$tmp/$(basename "$victim")"
  [ -n "$(check "$tmp")" ] || { echo "FAIL: $(basename "$victim") without nix passes the guard"; exit 1; }
done
echo "ok - every run of the tester runner installs nix"
