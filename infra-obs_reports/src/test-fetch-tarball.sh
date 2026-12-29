#!/usr/bin/env bash
# #2418: fetch-tarball.sh keeps only a whole archive; a truncated one fails at the integrity check, never at tar.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d); trap 'rm -rf -- "${t:?}"' EXIT
fail=0
ok()  { echo "PASS $1"; }; bad() { echo "FAIL $1"; fail=1; }
mkdir -p "$t/src/pkg"; head -c 200000 /dev/urandom > "$t/src/pkg/f"; tar czf "$t/good.tar.gz" -C "$t/src" pkg
head -c 1000 "$t/good.tar.gz" > "$t/cut.tar.gz"
run() { sh "$1" "$t/out" "${@:2}" > "$t/log" 2>&1; }

run "$here/fetch-tarball.sh" "file://$t/good.tar.gz" && cmp -s "$t/out" "$t/good.tar.gz" && ok "whole archive is kept" || bad "whole archive"
run "$here/fetch-tarball.sh" "file://$t/cut.tar.gz" && bad "truncated archive accepted" || {
  grep -q 'integrity check failed (truncated' "$t/log" && [ ! -e "$t/out" ] && ok "truncated download fails at the integrity check with its reason" || bad "truncated: $(cat "$t/log")"; }
run "$here/fetch-tarball.sh" "file://$t/cut.tar.gz" "file://$t/good.tar.gz" && ok "falls back to the next URL" || bad "no fallback"
run "$here/fetch-tarball.sh" "" "file://$t/good.tar.gz" && ok "an undeclared (empty) mirror URL is skipped" || bad "empty URL"
# mutant: without the integrity check the truncated file is accepted
sed 's/elif ! gzip -t "$out" 2>\/dev\/null; then/elif false; then/' "$here/fetch-tarball.sh" > "$t/mutant.sh"
cmp -s "$t/mutant.sh" "$here/fetch-tarball.sh" && bad "mutant is not a mutant"
run "$t/mutant.sh" "file://$t/cut.tar.gz" && ok "the no-integrity-check mutant is caught" || bad "mutant unnoticed"
grep -q 'sh /tmp/fetch-tarball.sh /tmp/pikchr.tar.gz' "$here/Dockerfile" && ok "the Dockerfile fetches through it" || bad "Dockerfile not wired"
[ "$fail" = 0 ] && echo "fetch-tarball: all cases pass" || exit 1
