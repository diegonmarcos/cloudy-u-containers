#!/usr/bin/env python3
"""#2243 dev_gha-status posts EVERY failed run, not only the newest one of a repo. The step script runs under sh with a stub curl:
  F  a failure that is not the newest run is posted to ci_gha, once
  S  the newest run, a success, goes to info_digest; an older success does not post
  R  a later success of the failed workflow resolves it (info_digest, from-ci_gha)
  H  a repo that does not answer fails the step
Run: python3 src/dags/test_gha_status_feed.py"""
import json, os, stat, subprocess, sys, tempfile, datetime
import yaml
HERE = os.path.dirname(os.path.abspath(__file__))
STEP = yaml.safe_load(open(os.path.join(HERE, "dev_gha-status.yaml")))["steps"][0]["command"]
NOW = datetime.datetime.now(datetime.timezone.utc)
STUB = r'''#!/usr/bin/env python3
import os, sys, json
a = sys.argv[1:]
url = [x for x in a if x.startswith("http")][0]
opt = lambda f: a[a.index(f) + 1]
if "-X" in a:
    heads = [a[i + 1] for i, x in enumerate(a) if x == "-H"]
    open(os.environ["POSTS"], "a").write(json.dumps({"topic": url.rsplit("/", 1)[1], "heads": heads, "body": opt("-d")}) + "\n")
    sys.exit(0)
runs = json.load(open(os.environ["RUNS"]))
if runs is None:
    print("404", end=""); sys.exit(0)
want = "failure" if "status=failure" in url else "timed_out" if "status=timed_out" in url else None
json.dump({"workflow_runs": [r for r in runs if not want or r["conclusion"] == want]}, open(opt("-o"), "w"))
print("200", end="")
'''

def run(i, wf, conclusion, minutes_ago):
    t = (NOW - datetime.timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"id": i, "run_attempt": 1, "workflow_id": wf, "name": "wf %d" % wf, "status": "completed", "conclusion": conclusion,
            "head_branch": "main", "html_url": "https://github.test/run/%d" % i, "created_at": t, "updated_at": t}

def poll(d, runs):
    json.dump(runs, open(d + "/runs.json", "w"))
    open(d + "/posts", "w").close()
    env = dict(os.environ, PATH=d + ":" + os.environ["PATH"], RUNS=d + "/runs.json", POSTS=d + "/posts", GHA_STATE_DIR=d + "/state",
               NTFY_URL="http://ntfy.test", GH_ORG="o", GH_REPOS="cloudy-x", GITHUB_TOKEN="t")
    p = subprocess.run(["sh", "-e", "-c", STEP], env=env, capture_output=True, text=True)
    posts = [json.loads(line) for line in open(d + "/posts")]
    return p, [(x["topic"], x["body"].rsplit("/", 1)[1]) for x in posts], posts

fails = []
def check(name, ok, got=""):
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + repr(got)))
    ok or fails.append(name)

with tempfile.TemporaryDirectory() as d:
    open(d + "/curl", "w").write(STUB)
    os.chmod(d + "/curl", os.stat(d + "/curl").st_mode | stat.S_IEXEC)
    first = [run(5, 2, "success", 1), run(4, 2, "success", 2), run(3, 1, "failure", 3), run(2, 3, "timed_out", 4), run(1, 1, "failure", 2000)]
    p, got, posts = poll(d, first)
    check("the step succeeds", p.returncode == 0, p.stderr)
    check("F every recent failure is posted, oldest first; one older than 24 h is not", [g for g in got if g[0] == "ci_gha"] == [("ci_gha", "2"), ("ci_gha", "3")], got)
    check("S only the newest success is reported", [g for g in got if g[0] == "info_digest"] == [("info_digest", "5")], got)
    p, got, _ = poll(d, first)
    check("F nothing is posted twice", got == [] and p.returncode == 0, got)
    p, got, posts = poll(d, [run(7, 2, "success", 0), run(6, 1, "success", 0.5)] + first)
    check("R a later success of the failed workflow resolves it", ("info_digest", "6") in got and any("from-ci_gha" in h for x in posts for h in x["heads"]), got)
    p, got, _ = poll(d, None)
    check("H a repo that does not answer fails the step", p.returncode != 0 and "ERROR: o/cloudy-x" in p.stderr and got == [], p.stderr)
sys.exit(1 if fails else 0)
