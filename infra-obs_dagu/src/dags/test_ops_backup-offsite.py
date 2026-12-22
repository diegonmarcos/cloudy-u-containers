#!/usr/bin/env python3
"""#2235: an offsite backup that did not reach OCI fails the run and alerts. DB: the upload verdict block; evidence: the newest
snapshot of the last 24 h; media: pipefail. Run: python3 src/dags/test_ops_backup-offsite.py  (exit 0 = pass)"""
import datetime, os, re, stat, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
read = lambda n: open(os.path.join(HERE, n)).read()
cmd = lambda f, s: [x for x in yaml.safe_load(read(f))["steps"] if x["name"] == s][0]["command"]
block = lambda c, m: re.search(r"# >>> %s\n(.*?)# <<< %s" % (m, m), c, re.S).group(1)
tmp = tempfile.mkdtemp()
def stub(name, body):
    p = os.path.join(tmp, name); open(p, "w").write("#!/bin/sh\n" + body); os.chmod(p, os.stat(p).st_mode | stat.S_IEXEC)
posts = os.path.join(tmp, "posts")
stub("curl", 'printf "%s\\n" "$*" >> "' + posts + '"\n')
fails = 0
def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + str(info))); fails += 0 if ok else 1
def sh(script, **env):
    open(posts, "w").close()
    r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=60,
                       env=dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], NTFY_URL="http://ntfy.invalid", ALERT_STATE_DIR=os.path.join(tmp, "s"), **env))
    return r, open(posts).read()

db = block(cmd("ops_backup-databases.yaml", "collect-and-upload"), "offsite-verdict")
r, p = sh(db, UPLOAD_OUT="x\noffsite upload OK\n")
check("DB: a good upload passes, posts nothing and stamps the offsite copy", r.returncode == 0 and p == "" and os.path.exists(os.path.join(tmp, "s", "offsite-db-ok")), p + r.stderr)
r, p = sh(db, UPLOAD_OUT="offsite upload FAILED")
check("DB: a failed upload fails the run and alerts", r.returncode == 1 and "Offsite DB backup FAILED" in p, p)

ev = block(cmd("ops_backup-evidence.yaml", "verify-and-prune"), "evidence-verdict")
# as the local shell hands the unquoted heredoc to the remote bash
remote = subprocess.run(["bash", "-c", "cat <<REMOTE\n" + ev + "\nREMOTE\n"], capture_output=True, text=True).stdout

# the collector host's date is busybox, which rejects the ISO "T" form
stub("date", 'case "$*" in *[0-9]T[0-9]*) echo "date: invalid date" >&2; exit 1 ;; esac\nexec /bin/date "$@"\n')
def evidence(age_h):
    t = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=age_h)).strftime("%Y-%m-%dT%H:%M:%S.68854186Z") if age_h is not None else None  # nanoseconds, as restic writes them
    stub("restic", "printf '%s' '" + ('[[{}, [{"time": "%s"}]]]' % t if t else "[]") + "'\n")
    return sh(remote)[0]
check("evidence: a snapshot of today passes", evidence(2).returncode == 0, remote)
check("evidence: only an old snapshot fails", evidence(80).returncode == 1)
check("evidence: an empty bucket fails", evidence(None).returncode == 1)
check("evidence: the failure posts an alert and exits 1", re.search(r"if ! ssh.*?Evidence vault upload FAILED.*?exit 1", cmd("ops_backup-evidence.yaml", "verify-and-prune"), re.S) is not None)
for f, st in (("ops_backup-databases.yaml", "collect-and-upload"), ("ops_backup-evidence.yaml", "verify-and-prune"), ("ops_backup-media.yaml", "backup-media")):
    c = "\n".join(l for l in cmd(f, st).split("\n") if not l.lstrip().startswith("#"))
    check("%s uploads with restic (rustic reads no RUSTIC_REPO and has no s3: backend)" % f, "restic backup" in c.replace("\\$R backup", "restic backup") and "rustic " not in c, c[-200:])
check("media: a failed `restic backup | tail` fails the step", "set -eo pipefail" in cmd("ops_backup-media.yaml", "backup-media"))
print("FAILED" if fails else "PASS"); sys.exit(1 if fails else 0)
