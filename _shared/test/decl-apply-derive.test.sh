#!/usr/bin/env bash
# #2468 decl-apply validates the render of the change it just committed: it derives (cloudy-t-infra decl-derive) after the dists
# are rendered and before the validate, and the validate takes that run's documents before it renders. `--selftest` plants mutants.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
check() { # decl-apply.yml caddy-validate-guard.yml
  python3 - "$1" "$2" <<'PY'
import sys, yaml
a, v = (yaml.safe_load(open(p)) for p in sys.argv[1:3])
bad = []
jobs = a["jobs"]
derive = str(jobs.get("derive", {}).get("steps", ""))
if "decl-derive" not in derive or "completed success" not in derive or "needs.render.outputs.sha" not in derive:
    bad.append("decl-apply does not derive the committed sha and wait for it to succeed")
val = jobs["validate"]
if "derive" not in val.get("needs", []) or "needs.derive.outputs.run" not in str(val.get("with", {}).get("derive_run", "")):
    bad.append("the validate does not wait for the derive or does not take its run")
names = [s.get("name", "") for s in v["jobs"]["validate"]["steps"]]
take = next((i for i, n in enumerate(names) if n.startswith("Take the documents derived")), None)
build = next((i for i, n in enumerate(names) if n.startswith("Build the dist of this commit")), None)
if take is None or build is None or take > build or "build-caddy" not in str(v["jobs"]["validate"]["steps"][take].get("run")):
    bad.append("the guard renders before it has the derived documents")
for b in bad:
    print("FAIL:", b)
sys.exit(1 if bad else 0)
PY
}
A="$ROOT/.github/workflows/decl-apply.yml"; V="$ROOT/.github/workflows/caddy-validate-guard.yml"
if [ "${1:-}" = "--selftest" ]; then
  t=$(mktemp -d); bad=0
  for m in 's/needs: \[render, derive\]/needs: render/' 's/derive_run: \${{ needs.derive.outputs.run }}/derive_run: ""/' 's/"completed success"/"completed"*/' 's/event_type:"decl-derive"/event_type:"x"/;s/decl-derive/x/g'; do
    sed "$m" "$A" > "$t/a.yml"
    if check "$t/a.yml" "$V" >/dev/null 2>&1; then echo "SURVIVED: $m"; bad=1; fi
  done
  sed 's/Take the documents derived/Skip the documents derived/' "$V" > "$t/v.yml"
  if check "$A" "$t/v.yml" >/dev/null 2>&1; then echo "SURVIVED: the guard step removed"; bad=1; fi
  rm -rf "$t"; [ $bad = 0 ] && echo "selftest: every mutation turned the test red"; exit $bad
fi
check "$A" "$V" && echo "ok: decl-apply derives before it validates"
