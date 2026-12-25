#!/usr/bin/env python3
"""#2243 dev_gha-status posts EVERY failed run, not only the newest one of a repo. The step script runs under sh with a stub curl:
  F  a failure that is not the newest run is posted to ci_gha, once
  S  the newest run, a success, goes to alert_resolve; an older success does not post
  R  a later success of the failed workflow resolves it (alert_resolve, from-ci_gha)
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

def proof(i, wf, conclusion, path, event):
    return dict(run(i, wf, conclusion, i % 50), path=".github/workflows/" + path, event=event)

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
    check("S only the newest success is reported", [g for g in got if g[0] == "alert_resolve"] == [("alert_resolve", "5")], got)
    p, got, _ = poll(d, first)
    check("F nothing is posted twice", got == [] and p.returncode == 0, got)
    p, got, posts = poll(d, [run(7, 2, "success", 0), run(6, 1, "success", 0.5)] + first)
    check("R a later success of the failed workflow resolves it", ("alert_resolve", "6") in got and any("from-ci_gha" in h for x in posts for h in x["heads"]), got)
    env_line = lambda n: yaml.safe_load(open(os.path.join(HERE, "dev_gha-status.yaml")))["env"]
    declared = {k: v for item in env_line(0) for k, v in item.items()}
    os.environ["PROOF_DISPATCH"], os.environ["PROOF_ALWAYS"] = declared["PROOF_DISPATCH"], declared["PROOF_ALWAYS"]
    proofs = [proof(20, 9, "failure", "profile-2326-mutation.yml", "workflow_dispatch"), proof(21, 10, "failure", "background-apps-1965.yml", "push"),
              proof(22, 11, "failure", "webview-proof.yml", "workflow_dispatch"), proof(23, 12, "failure", "wiki-1984-mutation.yml", "push"),
              proof(24, 13, "failure", "ship-cloud-wallet.yml", "workflow_dispatch")]
    p, got, posts = poll(d, proofs)
    check("P #2348 a proof failure never posts to an alert topic", p.returncode == 0 and sorted(g for g in got if g[0] == "alert_resolve") == [("alert_resolve", i) for i in ("20", "21", "22")], got)
    check("P a real failure (a push guard, a dispatched ship) still posts to ci_gha", sorted(g for g in got if g[0] == "ci_gha") == [("ci_gha", "23"), ("ci_gha", "24")], got)
    check("P a proof post carries no from- tag", not any("from-" in h for x in posts if x["topic"] == "alert_resolve" for h in x["heads"]), posts)
    # D #2398 a failed Ship run posts to deploy_ship once; a success, a skipped one, one older than an hour and a non-deploy workflow do not
    os.environ["DEPLOY_WORKFLOWS"] = declared["DEPLOY_WORKFLOWS"]
    dep = lambda i, wf, concl, path, ago: dict(run(i, wf, concl, ago), path=".github/workflows/" + path, event="push")
    ships = [dep(30, 20, "success", "ship.yml", 5), dep(31, 21, "failure", "ship-home-manager.yml", 6), dep(32, 22, "skipped", "ship.yml", 7),
             dep(33, 23, "failure", "ship.yml", 90), dep(34, 24, "failure", "ship-gen-configs.yml", 8)]
    def ship_poll(runs):
        import shutil; shutil.rmtree(d + "/state", ignore_errors=True)
        env = os.environ.copy()
        os.environ["GH_REPOS_TEST"] = "cloudy-t-infra"
        json.dump(runs, open(d + "/runs.json", "w")); open(d + "/posts", "w").close()
        e = dict(env, PATH=d + ":" + env["PATH"], RUNS=d + "/runs.json", POSTS=d + "/posts", GHA_STATE_DIR=d + "/state", NTFY_URL="http://ntfy.test", GH_ORG="o", GH_REPOS="cloudy-t-infra", GITHUB_TOKEN="t")
        seen = []
        for _ in range(2):
            open(d + "/posts", "w").close()
            p = subprocess.run(["sh", "-e", "-c", STEP], env=e, capture_output=True, text=True)
            seen.append((p, sorted((x["topic"], x["body"].rsplit("/", 1)[1]) for x in map(json.loads, open(d + "/posts")) if x["topic"] == "deploy_ship")))
        return seen
    (p, first_d), (_, again) = ship_poll(ships)
    want = [("deploy_ship", "31")]
    check("D #2398 only the fresh failed Ship posts to deploy_ship", p.returncode == 0 and first_d == want, (first_d, p.stderr))
    check("D a deploy result is posted once", again == [], again)
    saved = STEP
    for name, old, new in (("deploy results not posted", '"$NTFY_URL/deploy_ship"', '"$NTFY_URL/alert_resolve"'), ("every workflow is a deploy", "DEPLOY=0\n", "DEPLOY=1\n")):
        assert old in saved, name
        STEP = saved.replace(old, new, 1)
        (_, got_d), _ = ship_poll(ships)
        check("D mutant caught: " + name, got_d != want, got_d)
    STEP = saved
    import shutil; shutil.rmtree(d + "/state", ignore_errors=True)
    saved = STEP
    for name, old, new in (("no proof rule", "then TOPIC=alert_resolve; PRIORITY=2; TAG=\"test_tube,proof\"; fi", "then :; fi"),
                           ("every mutation is a proof", '[ "$EVENT" = workflow_dispatch ] && ', "")):
        assert old in saved, name
        STEP = saved.replace(old, new)
        import shutil; shutil.rmtree(d + "/state", ignore_errors=True)
        _, got, _ = poll(d, proofs)
        check("P mutant caught: " + name, sorted(g for g in got if g[0] == "ci_gha") != [("ci_gha", "23"), ("ci_gha", "24")], got)
    STEP = saved
    p, got, _ = poll(d, None)
    check("H a repo that does not answer fails the step", p.returncode != 0 and "ERROR: o/cloudy-x" in p.stderr and got == [], p.stderr)
sys.exit(1 if fails else 0)
