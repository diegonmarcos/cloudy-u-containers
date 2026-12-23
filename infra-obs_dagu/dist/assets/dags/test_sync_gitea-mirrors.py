#!/usr/bin/env python3
"""#2227: a mirror behind its GitHub head past the declared threshold alerts and fails; a fresh one is quiet; no token fails.
Runs the DAG step with a stub curl. Run: python3 src/dags/test_sync_gitea-mirrors.py  (exit 0 = pass)"""
import datetime, json, os, stat, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
step = yaml.safe_load(open(os.path.join(HERE, "sync_gitea-mirrors.yaml")))["steps"][0]["command"]
tmp = tempfile.mkdtemp()
curl = os.path.join(tmp, "curl")
open(curl, "w").write("""#!/bin/sh
for last; do :; done
case "$*" in *"-X POST"*) printf '%s\\n' "$*" >> "$FIX/posts"; exit 0 ;; esac
case "$last" in
  *"repos/search"*"page=1") cat "$FIX/search" ;;
  *"repos/search"*) echo '{"data":[]}' ;;
  */commits/*) cat "$FIX/github" ;;
  */branches/*) cat "$FIX/gitea" ;;
esac
""")
os.chmod(curl, os.stat(curl).st_mode | stat.S_IEXEC)
json.dump({"data": [{"mirror": True, "full_name": "diego/x", "default_branch": "main", "original_url": "https://github.com/diegonmarcos/x.git"}]},
          open(os.path.join(tmp, "search"), "w"))
iso = lambda h: (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%SZ")
fails = 0

def run(gh_sha, gh_age, my_sha, my_age, token="t", orphaned=""):
    json.dump({"sha": gh_sha, "commit": {"committer": {"date": iso(gh_age)}}}, open(os.path.join(tmp, "github"), "w"))
    json.dump({"commit": {"id": my_sha, "timestamp": iso(my_age)}}, open(os.path.join(tmp, "gitea"), "w"))
    open(os.path.join(tmp, "posts"), "w").close()
    env = dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], FIX=tmp, GITEA_TOKEN=token, GITHUB_TOKEN="g", GITEA_API="http://gitea.invalid",
               GITHUB_API="http://github.invalid", NTFY_URL="http://ntfy.invalid", MAX_LAG_HOURS="24", ORPHANED_MIRRORS=orphaned)
    r = subprocess.run(["bash", "-e", "-c", step], env=env, capture_output=True, text=True, timeout=60)
    return r, open(os.path.join(tmp, "posts")).read()

def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + info))
    fails += 0 if ok else 1

r, p = run("a", 1, "a", 1); check("same head: quiet", r.returncode == 0 and p == "", r.stdout + r.stderr)
r, p = run("b", 1, "a", 2); check("a push just made is not lag", r.returncode == 0 and p == "", r.stdout + r.stderr)
r, p = run("b", 30, "a", 40); check("a commit missing for more than the limit alerts", r.returncode == 1 and "lagging" in p, r.stdout + r.stderr)
r, p = run("b", 1, "a", 60); check("a mirror trailing by days alerts even with a fresh push", r.returncode == 1 and "lagging" in p, r.stdout)
json.dump({"message": "Moved Permanently"}, open(os.path.join(tmp, "moved"), "w"))
r, p = run("null", 1, "a", 1)
check("an answer without a head commit is reported, not a crash", r.returncode == 1 and "no head commit readable" in r.stdout, r.stdout + r.stderr)
r, p = run("a", 1, "a", 1, token=""); check("no token fails", r.returncode == 1, r.stdout)
r, p = run("null", 1, "a", 1, orphaned="diego/x")
check("a declared orphaned mirror is kept and not checked", r.returncode == 0 and p == "" and "orphaned mirror (declared)" in r.stdout, r.stdout + r.stderr)
r, p = run("null", 1, "a", 1, orphaned="diego/other")
check("another orphan declaration does not hide it", r.returncode == 1, r.stdout)
check("no sync is forced", "mirror-sync" not in step)
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
