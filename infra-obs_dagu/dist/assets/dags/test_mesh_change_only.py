#!/usr/bin/env python3
"""#2184 health_mesh-connectivity: change-only posts and retired VMs are not peers.
  C  the failure post happens only when the unreachable set differs from the stored one
  R  a recovered post follows a clear, once
  V  a VM with status retired (or retired:true) is filtered out of the peer list
Each check runs again against a planted mutation and must turn red.  Run: python3 src/dags/test_mesh_change_only.py"""
import os, sys, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "health_mesh-connectivity.yaml")).read()
def cmd(s): return yaml.safe_load(s)["steps"][0]["command"]
checks = [
 ("C failure post only on a changed set", lambda s: '[ "$FAILED" != "$(cat "$STATE" 2>/dev/null)" ]' in cmd(s) and cmd(s).index('"$FAILED" != ') < cmd(s).index("Mesh Health FAILED"),
   lambda s: s.replace('if [ "$FAILED" != "$(cat "$STATE" 2>/dev/null)" ]; then', 'if true; then')),
 ("R recovered post on clear, then state emptied", lambda s: "Mesh Health recovered" in cmd(s) and ': > "$STATE"' in cmd(s),
   lambda s: s.replace("Mesh Health recovered", "x")),
 ("V retired VMs are not peers", lambda s: '.value.status != \\"retired\\"' in s or ('(.value.status != "retired")' in cmd(s) and "retired != true" in cmd(s)),
   lambda s: s.replace('(.value.status != "retired") and (.value.retired != true)', 'true')),
]
bad = 0
for name, ok, mut in checks:
    a, b = ok(SRC), not ok(mut(SRC))
    print(("ok   " if a and b else "FAIL ") + name + ("" if b else " (mutant not caught)")); bad += 0 if a and b else 1
sys.exit(1 if bad else 0)
