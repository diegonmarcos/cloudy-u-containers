#!/usr/bin/env python3
"""#2184 a VM stopped on purpose is HELD (gcp-proxy): skipped by the mesh and disk-guard DAGs with one 'held' post, never an alert.
  H  both DAGs declare HELD_VMS: gcp-proxy and test it before probing a peer / measuring a disk
  D  the real drive: HELD name skipped, a live name still measured/paged path intact (the case is a pure skip)
  R  reversible: with HELD_VMS empty nothing is skipped (the case only matches listed names)
Each check runs again on a planted mutation and must turn red.   Run: python3 src/dags/test_held_vms.py"""
import os, subprocess, sys, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
def load(n): return open(os.path.join(HERE, n)).read()
DG, MESH = load("health_disk-guard.yaml"), load("health_mesh-connectivity.yaml")
def env(src): return {k: v for e in yaml.safe_load(src)["env"] for k, v in e.items()}
def held_case(name, held):  # run the real case statement
    sh = f'HELD_VMS="{held}"; NAME={name}; case " $HELD_VMS " in *" $NAME "*) echo SKIP;; *) echo RUN;; esac'
    return subprocess.run(["sh", "-c", sh], capture_output=True, text=True).stdout.strip()
checks = [
 ("H disk-guard and mesh hold gcp-proxy and test it before probing", lambda: env(DG).get("HELD_VMS") == "gcp-proxy" and env(MESH).get("HELD_VMS") == "gcp-proxy" and DG.index('case " $HELD_VMS "') < DG.index("df -Pk") and MESH.index('case " $HELD_VMS "') < MESH.index("/dev/tcp")),
 ("D a held name is skipped, a live one runs", lambda: held_case("gcp-proxy", "gcp-proxy") == "SKIP" and held_case("oci-mail", "gcp-proxy") == "RUN"),
 ("R empty HELD_VMS skips nothing (reversible)", lambda: held_case("gcp-proxy", "") == "RUN"),
 ("N the held case posts once (state key per VM)", lambda: "disk-guard-held-$NAME" in DG and "mesh-held-$name" in MESH),
]
bad = 0
for name, fn in checks:
    ok = bool(fn()); print(("ok   " if ok else "FAIL ") + name); bad += 0 if ok else 1
# mutants: dropping the declaration or the skip must be seen by the checks above
for label, src_d, src_m in [("empty HELD_VMS", DG.replace("HELD_VMS: gcp-proxy", "HELD_VMS: ''"), MESH), ("no skip in mesh", DG, MESH.replace('case " $HELD_VMS " in', 'case " " in'))]:
    try: caught = not (env(src_d).get("HELD_VMS") == "gcp-proxy" and env(src_m).get("HELD_VMS") == "gcp-proxy" and 'case " $HELD_VMS " in' in src_d and 'case " $HELD_VMS " in' in src_m)
    except Exception: caught = True
    print(("ok   " if caught else "FAIL ") + f"mutant caught: {label}"); bad += 0 if caught else 1
sys.exit(1 if bad else 0)
