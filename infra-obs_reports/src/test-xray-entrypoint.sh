#!/usr/bin/env bash
# #1978 the X-ray kinds of the reports entrypoint: `xray-full`, `xray-vm:<id>`, `xray-service:<name>`.
# The subject rides inside the one `report` input of the reports workflows, so the entrypoint is the first gate: a subject that is not a
# plain name ([A-Za-z0-9_.-]) must stop with exit 2 BEFORE any SSH/WireGuard/sops setup; each kind must dispatch the cloud-xray crate
# with XRAY_KIND / XRAY_SUBJECT exported. Self-check: the same assertions run against a copy with the subject gate removed and must fail.
set -uo pipefail
cd "$(dirname "$0")"
fail=0

# Only the entrypoint's first `case` (help, kinds, the subject gate) is executed, cut out into a temp script: the rest of the
# entrypoint writes ~/.ssh and /etc/ssh and starts WireGuard, which a tester must never do (a gate-less mutant would reach it).
gate_only() { # $1 = entrypoint, $2 = out file
  awk 'p==0 && /^case "\$\{1:-\}" in/ {p=1} p==1 {print} p==1 && /^esac/ {exit}' "$1" > "$2"
  echo 'echo "__past_the_gate__"; exit 0' >> "$2"
}

check() { # $1 = entrypoint file; prints failures, returns their count
  local ep="$1" n=0 rc g
  g=$(mktemp)
  gate_only "$ep" "$g"
  grep -q '^esac' "$g" || { echo "  FAIL: could not cut the first case block out of $ep"; rm -f "$g"; return 1; }
  for good in 'xray-full' 'xray-vm:oci-apps' 'xray-service:cloud-me_api.v2'; do
    out=$(sh "$g" "$good" 2>&1 </dev/null); rc=$?
    if [ "$rc" -ne 0 ] || ! printf '%s' "$out" | grep -q '__past_the_gate__'; then echo "  FAIL: '$good' was refused (exit $rc)"; n=$((n+1)); fi
  done
  for bad in 'xray-vm:' 'xray-vm:bad name' 'xray-vm:../etc' 'xray-service:a;b' 'xray-service:$(id)' 'xray-vm:a/b'; do
    out=$(sh "$g" "$bad" 2>&1 </dev/null); rc=$?
    if [ "$rc" -ne 2 ] || ! printf '%s' "$out" | grep -q 'bad X-ray subject'; then echo "  FAIL: '$bad' gave exit $rc, want 2 with 'bad X-ray subject'"; n=$((n+1)); fi
  done
  sh "$g" --help 2>&1 | grep -q 'xray-full' || { echo "  FAIL: --help does not list xray-full"; n=$((n+1)); }
  rm -f "$g"
  grep -q 'xray-full)[[:space:]]*export XRAY_KIND=full; exec bash "$REPORTS_DIR/build.sh" xray' "$ep" || { echo "  FAIL: xray-full dispatch"; n=$((n+1)); }
  grep -q 'xray-vm:\*)[[:space:]]*export XRAY_KIND=vm XRAY_SUBJECT="${CMD#xray-vm:}"; exec' "$ep" || { echo "  FAIL: xray-vm dispatch"; n=$((n+1)); }
  grep -q 'xray-service:\*)[[:space:]]*export XRAY_KIND=service XRAY_SUBJECT="${CMD#xray-service:}"; exec' "$ep" || { echo "  FAIL: xray-service dispatch"; n=$((n+1)); }
  return $n
}

echo "== entrypoint.sh"
check entrypoint.sh || fail=1

echo "== self-check: the subject gate removed must be caught"
tmp=$(mktemp -d)
sed 's/""|\*\[!A-Za-z0-9_.-\]\*) echo "cloud-data-reports: bad X-ray subject/__never__) echo "cloud-data-reports: bad X-ray subject/' entrypoint.sh > "$tmp/entrypoint.sh"
if cmp -s entrypoint.sh "$tmp/entrypoint.sh"; then echo "  FAIL: the mutation did not apply (gate line moved?)"; fail=1
elif check "$tmp/entrypoint.sh" >/dev/null; then echo "  FAIL: the mutant passed: the tester is hollow"; fail=1
else echo "  mutant caught"; fi
rm -f "$tmp/entrypoint.sh"; rmdir "$tmp"

[ "$fail" -eq 0 ] && echo "PASS test-xray-entrypoint" || { echo "FAIL test-xray-entrypoint"; exit 1; }
