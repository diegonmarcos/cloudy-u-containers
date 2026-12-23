#!/usr/bin/env python3
"""#2184 health_mesh-connectivity: change-only posts and retired VMs are not peers.
  C  the failure post happens only when the unreachable set differs from the stored one
  R  a recovered post follows a clear, once
  S  an SSH peer gets an SSH identification string, never junk
  V  a VM with status retired (or retired:true) is filtered out of the peer list
Each check runs again against a planted mutation and must turn red.  Run: python3 src/dags/test_mesh_change_only.py"""
import os, socket, subprocess, sys, threading, yaml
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
def probed(s):
    """Run the DAG's own probe() against a fake SSH server: what it sends, and whether it says the peer is up."""
    c = cmd(s); fn = c[c.index("probe() {"):]; fn = fn[:fn.index("\n}\n") + 3]
    got, srv = [], socket.socket()
    srv.bind(("127.0.0.1", 0)); srv.listen(1); srv.settimeout(10)
    def serve():
        k, _ = srv.accept(); k.settimeout(5); k.sendall(b"SSH-2.0-fake\r\n")
        try: got.append(k.recv(200))
        except OSError: pass
        k.close()
    t = threading.Thread(target=serve); t.start()
    # the fake listens on a free port; the SSH branch is the one for port 22, so the test names that port as 22
    fn = fn.replace('"$2" = 22', '"$2" = %d' % srv.getsockname()[1])
    rc = subprocess.run(["sh", "-c", fn + 'probe 127.0.0.1 %d' % srv.getsockname()[1]], timeout=20).returncode
    t.join(); srv.close()
    return rc == 0 and got[:1] != [] and got[0].startswith(b"SSH-2.0-")
checks.append(("S an SSH peer is probed with an SSH identification string", probed,
   lambda s: s.replace('printf "SSH-2.0-mesh-probe', 'printf "QUIT')))
bad = 0
for name, ok, mut in checks:
    a, b = ok(SRC), not ok(mut(SRC))
    print(("ok   " if a and b else "FAIL ") + name + ("" if b else " (mutant not caught)")); bad += 0 if a and b else 1
sys.exit(1 if bad else 0)
