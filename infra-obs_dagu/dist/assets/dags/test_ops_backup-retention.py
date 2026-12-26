#!/usr/bin/env python3
"""#2452 local dumps are removed only after the bucket copy is verified, and one day is kept. A fake restic serves `dump`
from a "bucket" directory; /var/backups is mapped to a temporary tree. R1 older verified copies are removed, the newest
verified copy of every dump is kept; R2 a missing object keeps the local file and reports; R3 a checksum mismatch keeps
it and reports; R4 an unverified newest file never removes the newest verified one; R5 a dump that exits non-zero is not
verified; R6 a databases/ file that differs from its collected/ name is kept; V the DAG posts one ops_backups error and
fails on a verification failure or a retention that did not finish. Mutants of each rule go RED.
Run: python3 src/dags/test_ops_backup-retention.py"""
import os, re, subprocess, sys, tempfile
import yaml
here = os.path.dirname(os.path.abspath(__file__))
LIB = open(os.path.join(here, "lib", "backup-retention.sh")).read()
dag = yaml.safe_load(open(os.path.join(here, "ops_backup-databases.yaml")))
cmd = [s for s in dag["steps"] if s["name"] == "collect-and-upload"][0]["command"]
fails = 0
def check(name, ok, info=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + str(info))); fails += 0 if ok else 1

NAMES = ["a-20261201.sql.gz", "a-20261202.sql.gz", "a-20261203.sql.gz", "b-c-20261201.sqlite.gz"]
NEWEST = ["a-20261203.sql.gz", "b-c-20261201.sqlite.gz"]
def run(lib, missing=None, corrupt=None, exits=None, differs=None):
    root = tempfile.mkdtemp()
    col, db, bkt, bin_ = (os.path.join(root, d) for d in ("collected", "databases", "bucket", "bin"))
    for d in (col, db, bkt, bin_): os.makedirs(d)
    w = lambda p, s: open(p, "w").write(s)
    for n in NAMES:
        w(os.path.join(db, n), "data of " + n)
        os.link(os.path.join(db, n), os.path.join(col, n))
        if n != missing: w(os.path.join(bkt, n), ("DATA of " if n == corrupt else "data of ") + n)
    if differs:
        os.unlink(os.path.join(db, differs)); w(os.path.join(db, differs), "another dump")
    stub = os.path.join(bin_, "restic")
    w(stub, '#!/bin/sh\nn=$(basename "$5"); cat "%s/$n" || exit 1; [ "$n" != "%s" ]\n' % (bkt, exits))
    os.chmod(stub, 0o755)
    r = subprocess.run(["bash", "-s"], input=lib.replace("/var/backups", root) + "\nbackup_retention 20261203\n",
                       capture_output=True, text=True, timeout=60, env={"PATH": bin_ + ":/usr/bin:/bin"})
    return r.stdout, sorted(os.listdir(col)), sorted(os.listdir(db))

def r1(lib):
    out, c, d = run(lib)
    return c == NEWEST and d == NEWEST and "RETENTION_DONE" in out and "RETENTION_FAILED" not in out, (out, c, d)
def r2(lib):
    out, c, d = run(lib, missing="a-20261202.sql.gz")
    return "a-20261202.sql.gz" in c and "a-20261202.sql.gz" in d and "RETENTION_FAILED a-20261202.sql.gz" in out, (out, c)
def r3(lib):
    out, c, d = run(lib, corrupt="a-20261201.sql.gz")
    return "a-20261201.sql.gz" in c and "a-20261201.sql.gz" in d and "RETENTION_FAILED a-20261201.sql.gz" in out, (out, c)
def r4(lib):
    out, c, d = run(lib, missing="a-20261203.sql.gz")
    return c == ["a-20261202.sql.gz", "a-20261203.sql.gz", "b-c-20261201.sqlite.gz"], (out, c)
def r5(lib):
    out, c, d = run(lib, exits="a-20261201.sql.gz")
    return "a-20261201.sql.gz" in c and "RETENTION_FAILED a-20261201.sql.gz" in out, (out, c)
def r6(lib):
    out, c, d = run(lib, differs="a-20261201.sql.gz")
    return "a-20261201.sql.gz" in d, (out, d)
check("R1 one verified copy per dump is left", *r1(LIB))
check("R2 a missing object keeps the file and reports", *r2(LIB))
check("R3 a checksum mismatch keeps the file and reports", *r3(LIB))
check("R4 an unverified newest file never removes the newest verified one", *r4(LIB))
check("R5 a dump that exits non-zero is not verified", *r5(LIB))
check("R6 a different databases/ file of the same name is kept", *r6(LIB))
def mutant(name, old, new, test):
    m = LIB.replace(old, new)
    check(name, m != LIB and not test(m)[0])
mutant("M1 no checksum compare is red", '[ "$br_got" = "$br_want" ]', "true", r3)
mutant("M2 no pipefail is red", "set -o pipefail; ", "", r5)
mutant("M3 no databases/ compare is red", 'cmp -s "/var/backups/databases/$br_prev" "/var/backups/collected/$br_prev" && ', "", r6)
mutant("M4 removing every verified copy is red", '[ "$br_key" = "$br_prev_key" ]', '[ -n "$br_prev" ]', r1)

block = re.search(r"# >>> retention-verdict\n(.*?)# <<< retention-verdict", cmd, re.S).group(1)
def verdict(block, out):
    t = tempfile.mkdtemp(); posts = os.path.join(t, "posts")
    open(os.path.join(t, "curl"), "w").write('#!/bin/sh\necho post >> "%s"\n' % posts); os.chmod(os.path.join(t, "curl"), 0o755)
    r = subprocess.run(["bash", "-c", block], capture_output=True, text=True,
                       env={"PATH": t + ":/usr/bin:/bin", "UPLOAD_OUT": out, "NTFY_URL": "http://ntfy.invalid"})
    return r.returncode, len(open(posts).readlines()) if os.path.exists(posts) else 0
check("V1 a clean retention passes and posts nothing", verdict(block, "offsite upload OK\nRETENTION_DONE") == (0, 0))
check("V2 unverified copies post one error and fail", verdict(block, "RETENTION_FAILED x\nRETENTION_FAILED y\nRETENTION_DONE") == (1, 1))
check("V3 a retention that did not finish posts and fails", verdict(block, "offsite upload OK") == (1, 1))
check("M5 no verdict is red", verdict("true", "RETENTION_FAILED x") != (1, 1))
check("V4 no age-based delete is left in the DAG", not re.search(r"-mtime \+\d+ -delete", cmd))
check("V5 retention runs only after a successful upload", re.search(r'if restic backup .*?; then\n.*?backup_retention .*?\n\s*else', cmd, re.S) is not None)
# the forget is the last command of the remote script: its status must not decide the step (the verdicts would be lost)
check("V6 a failed bucket forget cannot swallow the upload and retention verdicts",
      re.search(r'restic forget --tag databases .*--prune 2>/dev/null \|\| echo ', cmd) is not None)
print("FAILED" if fails else "PASS"); sys.exit(1 if fails else 0)
