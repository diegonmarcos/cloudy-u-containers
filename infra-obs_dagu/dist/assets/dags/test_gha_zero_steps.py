#!/usr/bin/env python3
"""#2384 dev_gha-zero-steps: a failed run that executed no step is a refusal by GitHub. The step script runs under sh with a
stub curl that answers with the API shapes of the vault's billing refusal of 2026-12-25:
  A  one alert for the refusal, naming the repo and GitHub's reason; a real failure (steps ran) is silent
  D  the same refusal is not posted again; two repos refused for one reason make one post
  R  a later success resolves it once
  H  a repo the token cannot read, or a failed post, fails the step and keeps the alert pending
Every rule is red under a mutant. Run: python3 src/dags/test_gha_zero_steps.py"""
import datetime, json, os, stat, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DOC = yaml.safe_load(open(os.path.join(HERE, "dev_gha-zero-steps.yaml")))
STEP = DOC["steps"][0]["command"]
NOW = datetime.datetime.now(datetime.timezone.utc)
# the annotation of a refused run, as GitHub sent it
REASON = ("The job was not started because recent account payments have failed or your spending limit needs to be "
          "increased. Please check the 'Billing & plans' section in your settings")

STUB = r'''#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
url = [x for x in a if x.startswith("http")][0]
opt = lambda f: a[a.index(f) + 1]
world = json.load(open(os.environ["WORLD"]))
if "-X" in a:
    if world.get("ntfy_down"):
        sys.exit(22)
    heads = dict(a[i + 1].split(": ", 1) for i, x in enumerate(a) if x == "-H")
    open(os.environ["POSTS"], "a").write(json.dumps({"topic": url.rsplit("/", 1)[1], "heads": heads, "body": opt("-d")}) + "\n")
    sys.exit(0)
path = url.split("api.github.com", 1)[1]
def answer(body, code="200"):
    json.dump(body, open(opt("-o"), "w"))
    print(code, end="")
    sys.exit(0)
if path.startswith("/user/repos"):
    answer([{"name": n, "archived": r.get("archived", False), "owner": {"login": "o"}} for n, r in world["repos"].items()])
name = path.split("/")[3]
repo = world["repos"][name]
if repo.get("http"):
    answer({"message": "no"}, repo["http"])
if "/actions/runs?" in path:
    want = "success" if "status=success" in path else "failure"
    answer({"workflow_runs": [r for r in repo["runs"] if r["conclusion"] == want]})
if path.endswith("/jobs?per_page=100"):
    run = [r for r in repo["runs"] if str(r["id"]) == path.split("/")[6]][0]
    answer({"total_count": 1, "jobs": [{"id": run["id"] * 10, "name": "emit", "conclusion": "failure",
                                        "steps": [{"name": "s%d" % i} for i in range(run["steps"])]}]})
if path.endswith("/annotations"):
    answer([{"path": ".github", "annotation_level": "failure", "title": "", "message": os.environ["STUB_REASON"]}])
sys.exit("unexpected " + path)
'''


def run(i, conclusion, steps, minutes_ago):
    return {"id": i, "conclusion": conclusion, "steps": steps, "html_url": "https://github.test/run/%d" % i,
            "created_at": (NOW - datetime.timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")}


VAULT = {"runs": [run(2, "failure", 0, 10), run(1, "failure", 0, 90)]}
BROKEN = {"runs": [run(3, "failure", 5, 10), run(4, "success", 3, 200)]}


def scenarios(step):
    r = {}
    with tempfile.TemporaryDirectory() as d:
        open(d + "/curl", "w").write(STUB)
        os.chmod(d + "/curl", os.stat(d + "/curl").st_mode | stat.S_IEXEC)

        def poll(repos, **extra):
            json.dump(dict({"repos": repos}, **extra), open(d + "/world.json", "w"))
            open(d + "/posts", "w").close()
            env = dict(os.environ, PATH=d + ":" + os.environ["PATH"], WORLD=d + "/world.json", POSTS=d + "/posts",
                       GHA_STATE_DIR=d + "/state", TMPDIR=d, NTFY_URL="http://ntfy.test", GH_ORG="o", GITHUB_TOKEN="t",
                       GHA_WINDOW_HOURS="24", STUB_REASON=REASON)
            p = subprocess.run(["sh", "-e", "-c", step], env=env, capture_output=True, text=True, timeout=60)
            return p, [json.loads(x) for x in open(d + "/posts")]

        world = {"vault": VAULT, "app": BROKEN, "quiet": {"runs": []}, "off": {"runs": [], "http": "404"},
                 "old": {"runs": [run(9, "failure", 0, 5)], "archived": True}}
        p, posts = poll(world, ntfy_down=True)
        r["failed_post_fails"] = p.returncode != 0
        p, posts = poll(world)
        r["one_alert"] = p.returncode == 0 and len(posts) == 1 and posts[0]["topic"] == "ci_gha" \
            and posts[0]["heads"]["Title"] == "GitHub Actions refused: vault" and REASON in posts[0]["body"] \
            and "https://github.test/run/2" in posts[0]["body"]
        if not r["one_alert"]:
            print(p.returncode, p.stdout, p.stderr[-800:], posts)
        p, posts = poll(world)
        r["once"] = p.returncode == 0 and posts == []
        p, posts = poll(dict(world, cgc=VAULT, data={"runs": [run(5, "failure", 0, 3)]}))
        r["grouped"] = len(posts) == 1 and posts[0]["heads"]["Title"] == "GitHub Actions refused: cgc data"
        # the window moved past the refusal and nothing ran: still open, still silent
        p, posts = poll({"vault": {"runs": []}})
        r["stays_open"] = posts == []
        back = {"vault": {"runs": [run(6, "success", 4, 1)]}}
        p, posts = poll(back)
        r["resolves"] = [(x["topic"], x["heads"]["Title"]) for x in posts] == [("alert_resolve", "[vault] GitHub Actions runs again")]
        p, posts = poll(back)
        r["resolves_once"] = posts == []
        p, posts = poll({"vault": {"runs": [], "http": "403"}})
        r["unreadable_fails"] = p.returncode != 0
    return r


fails = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    ok or fails.append(what)


def mutate(old, new):
    assert STEP.count(old) == 1, "mutant anchor gone: %r" % old
    return STEP.replace(old, new)


check(bool(DOC["schedule"]) and "GITHUB_TOKEN" not in str(DOC["env"]), "scheduled, the token passes through (no literal env entry)")
for k, v in scenarios(STEP).items():
    check(v, k)
for name, old, new, rule in (
        ("every failed run is a refusal", "add // 0' \"$TMP/body\")\" = 0 ] || continue", "add // 0' \"$TMP/body\")\" -ge 0 ] || continue", "one_alert"),
        ("no dedup", 'if [ "$(sed -n 2p "$STATE/$repo" 2>/dev/null)" != "$REASON" ]; then', "if true; then", "once"),
        ("a failed post is ignored", 'echo "ERROR: ntfy post for ${NAMES} failed" >&2; BAD=1', ":", "failed_post_fails"),
        ("never resolves", "if curl -sf -o /dev/null -X POST \"$NTFY_URL/alert_resolve\"", "if false \"$NTFY_URL/alert_resolve\"", "resolves"),
        ("unreadable repo ignored", 'from the runs API" >&2; BAD=1; continue ;;', 'from the runs API" >&2; continue ;;', "unreadable_fails")):
    check(not scenarios(mutate(old, new))[rule], "mutant '%s' is red (%s)" % (name, rule))
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
