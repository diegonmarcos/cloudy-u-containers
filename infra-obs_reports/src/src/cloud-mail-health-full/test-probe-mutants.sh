#!/usr/bin/env bash
# #2446 mutants of the liveness retry (src/probe.rs): each one must turn `cargo test probe::` red. CI only (needs cargo).
set -uo pipefail
cd "$(dirname "$0")"
F=src/probe.rs
cp "$F" "$F.orig"
trap 'mv "$F.orig" "$F"' EXIT
survived=0
mutant() { # label, sed expression
  cp "$F.orig" "$F"
  sed -i "$2" "$F"
  if cmp -s "$F" "$F.orig"; then echo "::error::mutant did not apply: $1"; survived=1; return; fi
  if cargo test probe:: >mutant.log 2>&1; then echo "::error::mutant survived: $1"; survived=1
  elif ! grep -q "test result: FAILED" mutant.log; then echo "::error::mutant broke the build instead of a test: $1"; tail -20 mutant.log; survived=1
  else echo "mutant red: $1"; fi
}
mutant "one try only"                 's|let tries = backoff.len() + 1;|let tries = 1;|'
mutant "down port is not critical"    's|severity: if ok { Severity::Info } else { down },|severity: Severity::Info,|'
mutant "finding drops the tries"      's|CLOSED on every try — {}", self.address, self.log())|CLOSED on every try", self.address)|'
mutant "batch probe asks once"        's|for n in 1 2 3; do|for n in 1; do|'
mutant "probe log counts as answer"   "s|!l.starts_with(\"PROBE \") \&\& l.contains(needle)|l.contains(needle) \|\| l.starts_with(\"PROBE \")|"
rm -f mutant.log
exit $survived
