#!/usr/bin/env python3
"""Guard: lib/retire-paca.sh removes no container unless the backup came back from the store and matched, and never
touches a named volume beyond listing and reading it. Runs the script against a fake docker/restic/sudo.
Run: python3 src/dags/test_ops_retire-paca.py (exit 0 = pass)"""
import os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "lib", "retire-paca.sh")

DOCKER = r'''#!/usr/bin/env python3
import os, sys
s = os.environ["STATE"]; a = sys.argv[1:]
def get(f): return open(os.path.join(s, f)).read().split()
def put(f, v): open(os.path.join(s, f), "w").write("\n".join(v))
open(os.path.join(s, "log"), "a").write(" ".join(a) + "\n")
if a[0] == "ps": print("\n".join(get("all") if "-a" in a else get("up")))
elif a[0] == "stop": put("up", [c for c in get("up") if c not in a[1:]])
elif a[0] == "start": put("up", get("up") + a[1:])
elif a[0] == "rm": put("all", [c for c in get("all") if c not in a[1:]])
elif a[:2] == ["volume", "ls"]: print("\n".join(get("vols")))
elif a[:2] == ["network", "ls"]: print("paca_paca-net")
elif a[0] == "inspect": print("postgres:16-alpine")
elif a[0] == "run" and "tar" in a: sys.stdout.write("tar-bytes")
elif a[0] == "run" and "sh" in a: print("abc  ./f")
elif a[0] == "exec":
    if "pg_dump" in a: print("dump-bytes")
    elif "psql" in a: print("public.t %s" % (os.environ.get("RESTORED_ROWS", "3") if "paca-restore-test" in a else "3"))
    elif "-l" in a: print("1; TABLE t")
'''
RESTIC = r'''#!/bin/sh
case "$1" in
  backup) rm -rf "$STATE/store"; cp -r "$2" "$STATE/store"; [ -z "$CORRUPT" ] || echo x >> "$STATE/store/paca-postgres.dump"; echo "snapshot 0123abcd saved" ;;
  restore) mkdir -p "$4$PACA_BACKUP_DIR" && cp -r "$STATE/store/." "$4$PACA_BACKUP_DIR/" ;;
esac
'''
SUDO = '#!/bin/sh\n[ "$1" = chown ] && exit 0\nexec "$@"\n'
ALL = "paca-gateway paca-web paca-api paca-realtime paca-postgres paca-valkey".split()
VOLS = ["paca_paca_" + v for v in "postgres valkey backend_plugins frontend_plugins mcp_plugins".split()]
failures = []


def run(apply, script=SCRIPT, **env):
    d = tempfile.mkdtemp()
    for name, body in (("docker", DOCKER), ("restic", RESTIC), ("sudo", SUDO)):
        p = os.path.join(d, name); open(p, "w").write(body); os.chmod(p, 0o755)
    for f, v in (("all", ALL), ("up", ALL), ("vols", VOLS)):
        open(os.path.join(d, f), "w").write("\n".join(v))
    e = dict(os.environ, PATH=d + ":" + os.environ["PATH"], STATE=d, PACA_BACKUP_DIR=d + "/bk",
             PACA_DEPLOY_DIR=d, RESTIC_REPOSITORY="fake", PACA_WAIT="0", **env)
    r = subprocess.run(["bash", "-s", "--", apply], input=open(script).read(), env=e, capture_output=True, text=True)
    left = open(os.path.join(d, "all")).read().split(), open(os.path.join(d, "vols")).read().split()
    return r, left, d


def volume_verbs(d):
    return {l.split()[1] for l in open(d + "/log").read().splitlines() if l.startswith("volume ")}


def check(name, ok, r):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok:
        failures.append(name); print(r.stdout[-1500:], r.stderr[-1500:])


r, (c, v), d = run("no")
check("APPLY=no backs up, verifies and removes nothing", r.returncode == 0 and len(c) == 6 and os.path.exists(d + "/bk/VERIFIED"), r)
r, (c, v), d = run("yes")
check("APPLY=yes removes the containers after a verified restore", r.returncode == 0 and c == [] and os.path.exists(d + "/.retired"), r)
check("the volumes are kept and only ever listed", len(v) == 5 and volume_verbs(d) == {"ls"}, r)
r, (c, v), d = run("yes", CORRUPT="1")
check("a corrupted store copy removes nothing", r.returncode != 0 and len(c) == 6, r)
r, (c, v), d = run("yes", RESTORED_ROWS="2")
check("a row count mismatch removes nothing", r.returncode != 0 and len(c) == 6, r)

mutant = tempfile.NamedTemporaryFile("w", delete=False)
mutant.write(open(SCRIPT).read().replace('die "restored row counts differ"', "true")); mutant.close()
r, (c, v), d = run("yes", script=mutant.name, RESTORED_ROWS="2")
check("mutant without the row count check is detected", c == [], r)
sys.exit(1 if failures else 0)
