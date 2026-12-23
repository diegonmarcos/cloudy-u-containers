#!/usr/bin/env python3
"""#2242: gitea sole-copy backup, restore test and empty/stale alert. Runs lib/gitea-backup.sh and both DAG steps for real on
a fixture data dir, with restic, sqlite3, ssh, sudo and curl stubbed. Mutants prove the checks. Run: python3 src/dags/test_ops_backup-gitea.py"""
import json, os, shutil, sqlite3, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = open(os.path.join(HERE, "lib", "gitea-backup.sh")).read()
fails = 0
def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + str(info)[-400:])); fails += 0 if ok else 1

SQLITE = r'''#!/usr/bin/env python3
import sqlite3, sys
db, sql = sys.argv[-2], sys.argv[-1]
c = sqlite3.connect(db)
if sql.startswith(".backup"):
    d = sqlite3.connect(sql.split("'")[1]); c.backup(d); d.close()
else:
    for r in c.execute(sql): print(r[0])
'''
RESTIC = r'''#!/usr/bin/env python3
import datetime, json, os, shutil, sys
repo = os.environ["RESTIC_REPOSITORY"]; a = sys.argv[1:]
if a[0] == "--retry-lock": a = a[2:]
cmd = a[0]
ids = sorted(int(x) for x in os.listdir(repo) if x.isdigit()) if os.path.isdir(repo) else []
if not os.path.isdir(repo): sys.exit(1)
last = os.path.join(repo, str(ids[-1])) if ids else None
def files():
    for r, _, fs in os.walk(last + "/tree"):
        for f in fs: yield os.path.join(r, f)
if cmd == "backup":
    d = os.path.join(repo, str((ids[-1] if ids else 0) + 1))
    for p in [x for x in a[1:] if x.startswith("/")]:
        t = d + "/tree" + p
        os.makedirs(os.path.dirname(t), exist_ok=True)
        shutil.copytree(p, t, dirs_exist_ok=True) if os.path.isdir(p) else shutil.copy2(p, t)
    open(d + "/time", "w").write(datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.123456789Z"))
elif cmd == "snapshots": print(json.dumps([{"time": open(os.path.join(repo, str(i), "time")).read()} for i in ids], separators=(",", ":")))
elif cmd == "stats": print(json.dumps({"total_size": sum(os.path.getsize(f) for f in files())}, separators=(",", ":")))
elif cmd == "restore": shutil.copytree(last + "/tree", a[a.index("--target") + 1], dirs_exist_ok=True)
elif cmd == "ls":
    for f in files(): print(json.dumps({"path": f[len(last + "/tree"):], "size": os.path.getsize(f)}, separators=(",", ":")))
'''

def fixture():
    t = tempfile.mkdtemp()
    b = os.path.join(t, "bin"); os.makedirs(b)
    def stub(n, body): open(os.path.join(b, n), "w").write(body); os.chmod(os.path.join(b, n), 0o755)
    stub("sqlite3", SQLITE); stub("restic", RESTIC)
    # busybox date, as on the VM: -d takes "YYYY-MM-DD HH:MM:SS" (or @epoch) and rejects restic's ISO form
    stub("date", '#!/bin/sh\np=; for a; do [ "$p" = -d ] && case "$a" in @*) ;; *T*|*.*|*Z) echo "date: invalid date $a" >&2; exit 1 ;; esac; p=$a; done\nexec %s "$@"\n' % shutil.which("date"))
    stub("curl", '#!/bin/sh\necho "$*" >> "%s/posts"\n' % t)
    stub("sudo", '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n')
    stub("ssh", '#!/bin/sh\nfor a; do last=$a; done\necho "$*" >> "%s/ssh-argv"\nexec sh -c "$last"\n' % t)
    data = os.path.join(t, "data")
    for d in ("gitea/conf", "git/repositories/diego", "git/lfs", "ssh", "gitea/indexers"): os.makedirs(os.path.join(data, d))
    open(data + "/gitea/conf/app.ini", "w").write("[security]\n")
    open(data + "/gitea/indexers/junk", "w").write("x")
    def git(*a): subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"] + list(a), check=True, capture_output=True)
    work = os.path.join(t, "work"); git("init", work); open(work + "/f", "w").write("sole copy\n"); git("-C", work, "add", "f"); git("-C", work, "commit", "-m", "c")
    for n in ("mine", "mirrored", "orphan"): git("clone", "--bare", work, data + "/git/repositories/diego/%s.git" % n)
    c = sqlite3.connect(data + "/gitea/gitea.db")
    c.executescript("""create table repository(id integer, owner_name text, lower_name text, is_mirror int, is_empty int);
      create table mirror(repo_id int); create table user(id int); create table lfs_meta_object(oid text);
      insert into repository values(1,'Diego','mine',0,0),(2,'diego','mirrored',1,0),(3,'diego','orphan',1,0);
      insert into mirror values(2); insert into user values(1);""")
    c.commit(); c.close()
    os.makedirs(os.path.join(t, "repo")); os.makedirs(os.path.join(t, "scratch"))
    env = {"PATH": b + ":" + os.environ["PATH"], "HOME": t, "GITEA_DATA": data, "GITEA_STAGE": t + "/stage",
           "GITEA_SCRATCH": t + "/scratch", "RESTIC_REPOSITORY": t + "/repo"}
    return t, env

def run(env, mode, script=SCRIPT):
    return subprocess.run(["sh", "-s", "--", mode], input=script, env=env, capture_output=True, text=True, timeout=120)

t, env = fixture()
r = run(env, "check"); check("no snapshot at all is EMPTY and fails", r.returncode == 1 and "EMPTY" in r.stdout, r.stdout + r.stderr)
r = run(env, "backup"); check("backup runs", r.returncode == 0 and "gitea backup OK" in r.stdout, r.stdout + r.stderr)
tree = t + "/repo/1/tree" + env["GITEA_DATA"]
check("a non-mirror repository and a mirror without upstream are saved", all(os.path.isdir(tree + "/git/repositories/diego/%s.git" % n) for n in ("mine", "orphan")))
check("a pull mirror and the indexer are not saved", not os.path.exists(tree + "/git/repositories/diego/mirrored.git") and not os.path.exists(tree + "/gitea/indexers"))
check("database and config are saved, the staging copy is removed",
      os.path.getsize(t + "/repo/1/tree" + env["GITEA_STAGE"] + "/gitea.db") > 0 and os.path.isfile(tree + "/gitea/conf/app.ini") and not os.path.exists(env["GITEA_STAGE"]))
r = run(env, "restore"); check("restore test passes and leaves no scratch", r.returncode == 0 and "2 sole-copy repositories" in r.stdout and os.listdir(env["GITEA_SCRATCH"]) == [], r.stdout + r.stderr)
r = run(env, "check"); check("a fresh snapshot passes", r.returncode == 0 and "FRESH" in r.stdout, r.stdout + r.stderr)

def damaged(fn, mode="restore"):
    t2, e2 = fixture(); run(e2, "backup"); fn(t2 + "/repo/1", t2 + "/repo/1/tree" + e2["GITEA_DATA"], t2 + "/repo/1/tree" + e2["GITEA_STAGE"])
    return run(e2, mode), e2
for name, fn in (("a corrupt database", lambda s, d, g: open(g + "/gitea.db", "w").write("junk" * 100)),
                 ("a missing app.ini", lambda s, d, g: os.remove(d + "/gitea/conf/app.ini")),
                 ("a missing repository object", lambda s, d, g: shutil.rmtree(d + "/git/repositories/diego/mine.git/objects") or os.makedirs(d + "/git/repositories/diego/mine.git/objects"))):
    r, e2 = damaged(fn); check("restore test fails on " + name, r.returncode != 0 and os.listdir(e2["GITEA_SCRATCH"]) == [], r.stdout + r.stderr)

# an offset in the snapshot time counts: 27 h old written as +05:00 is stale, 25 h old written as -05:00 is not
import datetime
def at(hours, off):
    tz = datetime.timezone(datetime.timedelta(hours=off))
    iso = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=hours)).astimezone(tz).isoformat()
    return lambda s, d, g: open(s + "/time", "w").write(iso)
r, _ = damaged(at(27.5, 5), "check"); check("27 h with a positive offset is STALE", r.returncode == 1 and "27 h old" in r.stdout, r.stdout + r.stderr)
r, _ = damaged(at(24.5, -5), "check"); check("24 h with a negative offset is FRESH", r.returncode == 0 and "24 h old" in r.stdout, r.stdout + r.stderr)
def stale(s, d, g): open(s + "/time", "w").write("2020-01-01T00:00:00.1Z")
def nodb(s, d, g): open(g + "/gitea.db", "w").close()
for name, fn, word in (("a stale snapshot", stale, "STALE"), ("an empty database in the snapshot", nodb, "EMPTY")):
    r, _ = damaged(fn, "check"); check(name + " fails the check", r.returncode == 1 and word in r.stdout, r.stdout + r.stderr)
for name, fn, a, b in (("the age limit is not applied", stale, '[ "$age" -le "$MAX_HOURS" ] ||', "true ||"),
                       ("the database size is not looked at", nodb, '[ "${size:-0}" -gt 0 ] ||', "true ||")):
    m = SCRIPT.replace(a, b)
    t3, e3 = fixture(); run(e3, "backup"); fn(t3 + "/repo/1", None, t3 + "/repo/1/tree" + e3["GITEA_STAGE"])
    check("mutant is caught: " + name, m != SCRIPT and run(e3, "check", m).returncode == 0, "mutation did not change the verdict")

# the DAG steps, end to end through the remote wrapper: alert on empty/stale, resolve when fresh
def dag(f, env, t):
    d = yaml.safe_load(open(os.path.join(HERE, f)))
    e = dict(env, NTFY_URL="http://x", ALERT_LIB=HERE + "/lib/alert-state.sh", BACKUP_LIB=HERE + "/lib", ALERT_STATE_DIR=t + "/state",
             RUSTIC_REPO=t + "/repo", BACKUP_S3_ACCESS_KEY="ak", BACKUP_S3_SECRET_KEY="sk'q", RUSTIC_PASSWORD="pw-SENTINEL")
    r = subprocess.run(["sh", "-c", d["steps"][0]["command"]], env=e, capture_output=True, text=True, timeout=120)
    posts = open(t + "/posts").read() if os.path.exists(t + "/posts") else ""
    return r, posts, d
t, env = fixture()
r, posts, d = dag("ops_backup-gitea-check.yaml", env, t)
check("check DAG: empty repository alerts and fails", r.returncode == 1 and "empty or stale" in posts and "schedule" in d, r.stdout + r.stderr)
r, posts, d = dag("ops_backup-gitea.yaml", env, t)
check("backup DAG: backs up and restore-tests", r.returncode == 0 and "restore test OK" in r.stdout and "schedule" in d, r.stdout + r.stderr)
check("credentials are in no ssh argument", "SENTINEL" not in open(t + "/ssh-argv").read())
r, posts, _ = dag("ops_backup-gitea-check.yaml", env, t)
check("check DAG: fresh resolves the alert", r.returncode == 0 and "fresh again" in posts, r.stdout + r.stderr)
shutil.rmtree(t + "/repo")
r, posts, _ = dag("ops_backup-gitea.yaml", env, t)
check("backup DAG: a failed upload alerts and fails", r.returncode == 1 and "Gitea backup FAILED" in posts, r.stdout + r.stderr)
print("FAILED" if fails else "PASS"); sys.exit(1 if fails else 0)
