#!/usr/bin/env python3
"""#1994 tester: ops_backup-databases links the collector's own dumps into collected/ instead of copying them.
On oci-apps databases/ and collected/ share one filesystem; the old `cp` kept every local dump twice
(3.6 GB of byte-identical copies, 2026-12-14). L0 the DAG parses as YAML; L1 the collect step hard-links today's
local dumps (no plain cp of databases/ into collected/); L2 run on a fake tree, today's dumps end up as the SAME
inode in both dirs; L3 an older byte-identical copy is relinked (duplicate freed); L4 a same-named but DIFFERENT
file in collected/ is never replaced; L5 a dump pulled from another VM (no twin in databases/) is untouched;
L6 every dump is still readable in both dirs; mutations: the pre-fix cp block (M1) and a relink without cmp (M2) go RED."""
import os, re, subprocess, sys, tempfile
import yaml
here = os.path.dirname(os.path.abspath(__file__))
y = open(os.path.join(here, "ops_backup-databases.yaml")).read()
fails = 0
def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name); fails += 0 if cond else 1
try:
    steps = {s["name"]: s for s in yaml.safe_load(y)["steps"]}; ok = True
except Exception as e:
    print("parse error:", e); steps = {}; ok = False
check("L0 the DAG parses as YAML (as Dagu loads it)", ok)
cmd = steps.get("collect-and-upload", {}).get("command", "")
m = re.search(r"# Link local oci-apps dumps.*?bash <<REMOTE\n(.*?)\nREMOTE\n", cmd, re.S)
check("L1a the collector's link block is present", bool(m))
body = m.group(1) if m else ""
check("L1b today's local dumps are hard-linked, never plainly copied", 'ln -f "\\$f" /var/backups/collected/' in body
      and not re.search(r"^\s*cp /var/backups/databases/", cmd, re.M))

def run(block):
    root = tempfile.mkdtemp()
    db, col = os.path.join(root, "databases"), os.path.join(root, "collected")
    os.makedirs(db); os.makedirs(col)
    w = lambda p, s: open(p, "w").write(s)
    w(os.path.join(db, "ntfy-20261214.sqlite.gz"), "today")              # today, local
    w(os.path.join(db, "gitea-20261213.sqlite.gz"), "yesterday")         # older local dump
    w(os.path.join(col, "gitea-20261213.sqlite.gz"), "yesterday")        # its byte-identical copy (old cp)
    w(os.path.join(db, "umami-20261213.sql.gz"), "local-version")
    w(os.path.join(col, "umami-20261213.sql.gz"), "other-version")       # same name, different bytes
    w(os.path.join(col, "remote-20261214.sql.gz"), "pulled")             # pulled from another VM
    # render the heredoc exactly as the local shell hands it to the remote bash (STAMP expanded, \$ kept)
    script = subprocess.run(["bash", "-c", "cat <<REMOTE\n" + block + "\nREMOTE\n"], env={"STAMP": "20261214", "PATH": "/usr/bin:/bin"},
                            capture_output=True, text=True).stdout.replace("/var/backups", root)
    r = subprocess.run(["bash", "-s"], input=script, capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"})
    same = lambda n: os.path.samefile(os.path.join(db, n), os.path.join(col, n))
    read = lambda d, n: open(os.path.join(d, n)).read()
    return r, same, read, db, col

if body:
    r, same, read, db, col = run(body)
    check("L2 today's dump is one inode in databases/ and collected/", same("ntfy-20261214.sqlite.gz"))
    check("L3 an older byte-identical copy is relinked (duplicate freed)", same("gitea-20261213.sqlite.gz"))
    check("L4 a same-named DIFFERENT file in collected/ is kept as it is", not same("umami-20261213.sql.gz")
          and read(col, "umami-20261213.sql.gz") == "other-version" and read(db, "umami-20261213.sql.gz") == "local-version")
    check("L5 a pulled remote dump is untouched", read(col, "remote-20261214.sql.gz") == "pulled")
    check("L6 every dump still reads back in both dirs, block exits 0", r.returncode == 0 and read(col, "ntfy-20261214.sqlite.gz") == "today"
          and read(db, "gitea-20261213.sqlite.gz") == "yesterday")
    m1 = "mkdir -p /var/backups/collected\ncp /var/backups/databases/*${STAMP}* /var/backups/collected/ 2>/dev/null || true"
    check("M1 the pre-#1994 block (plain cp) is caught (today's dump kept twice)", not run(m1)[1]("ntfy-20261214.sqlite.gz"))
    m2 = body.replace(' && cmp -s "\\$c" "\\$d"', "")
    _, s2, rd2, _, c2 = run(m2)
    check("M2 mutation dropping the cmp guard is caught (a different file would be replaced)", m2 != body and rd2(c2, "umami-20261213.sql.gz") != "other-version")
sys.exit(1 if fails else 0)
