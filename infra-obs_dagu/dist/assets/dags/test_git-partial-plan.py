#!/usr/bin/env python3
"""#2239 lib/git-partial-plan.py refuses fail-closed: private repos, security_data_scan history walkers (derived from
repo_scan + registry renamed_from, so a future repo_scan entry is excluded with no edit here), unreadable sources,
dirs outside REPO_MAP, agent clones whose origin is not on Gitea; and plans octocode with promisor "gitea" at the
declared base, agent clones with promisor origin and an idle window. Each rule is proven red by a mutant.
Run: python3 src/dags/test_git-partial-plan.py   (exit 0 = pass)"""
import io, json, os, sys, tempfile, contextlib

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "lib", "git-partial-plan.py")).read()
BASE = "http://10.0.0.6:3002/diego"
MAP = "cloudy-t-infra:cloudy-t-infra cloudy-a-docs:cloudy-a-docs cloud-me-pvt-data:cloud-me-pvt-data CG-circus:CG-circus"
PRIV = "cloud-me-pvt-data cloud-me-pvt-my-ai"
fails = 0


def check(ok, msg):
    global fails
    print(("ok   " if ok else "FAIL ") + msg)
    fails += 0 if ok else 1


def clone(root, vol, d, origin):
    g = os.path.join(root, vol, "_data", d, ".git")
    os.makedirs(g)
    open(os.path.join(g, "config"), "w").write('[core]\n\tbare = false\n[remote "origin"]\n\turl = %s\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' % origin)


def world(root, scan=None):
    o = os.path.join(root, "octocode_repos", "_data")
    for d in ("cloudy-t-infra", "cloudy-a-docs", "cloud-me-pvt-data", "CG-circus"):
        clone(root, "octocode_repos", d, "git@github.com:diegonmarcos/%s.git" % d)
    clone(root, "cloud-git-tree", "cloud-u-linux", BASE + "/cloudy-u-linux.git")
    clone(root, "cloud-git-tree", "front", "https://github.com/diegonmarcos/front.git")
    clone(root, "cloud-git-tree", "front-unity", BASE + "/front-unity.git")
    p = os.path.join(o, "cloudy-t-infra", "1_cloud-configs", "dist"); os.makedirs(p)
    scan = scan if scan is not None else [{"path": "~/git/cloud-t-infra"}, {"path": "~/git/cloud-u-linux"},
                                          {"path": "~/git/CG-circus", "scan_history": False}]
    json.dump({"repo_scan": {"repos": scan}}, open(os.path.join(p, "build-reports.json"), "w"))
    r = os.path.join(o, "_git-repos-master", "0_registry"); os.makedirs(r)
    json.dump({"g": [{"name": "cloudy-t-infra", "renamed_from": ["cloud-infra", "cloud-t-infra"]},
                     {"name": "cloudy-u-linux", "renamed_from": ["cloud-u-linux"]}]}, open(os.path.join(r, "repos.json"), "w"))


def plan(src, root, vol, d):
    ns = {"__name__": "plan"}
    exec(src.replace('VOLS = "/var/lib/docker/volumes"', "VOLS = %r" % root), ns)
    out = io.StringIO()
    rc = 0
    with contextlib.redirect_stdout(out):
        try:
            ns["main"](["x", vol, d, BASE + "/", MAP, PRIV])
        except SystemExit as e:
            rc = e.code
    return rc, out.getvalue().strip()


def suite(src, quiet=False):
    res = []
    with tempfile.TemporaryDirectory() as t:
        world(t)
        rc, out = plan(src, t, "octocode_repos", "cloudy-a-docs")
        res.append((rc == 0 and "URL=%s/cloudy-a-docs.git PROMISOR=gitea IDLE_MIN=" % BASE in out, "octocode plans promisor gitea at the declared base: " + out))
        rc, out = plan(src, t, "octocode_repos", "cloud-me-pvt-data")
        res.append((rc == 3 and "private" in out, "a private repo is refused: " + out))
        rc, out = plan(src, t, "octocode_repos", "cloudy-t-infra")
        res.append((rc == 3 and "security_data_scan" in out, "a history-walked repo is refused under its current name: " + out))
        rc, out = plan(src, t, "octocode_repos", "CG-circus")
        res.append((rc == 0, "a repo_scan entry without scan_history is not a history walker: " + out))
        rc, out = plan(src, t, "octocode_repos", "nope")
        res.append((rc == 3, "a dir that is not a clone is refused: " + out))
        rc, out = plan(src, t, "cloud-git-tree", "cloud-u-linux")
        res.append((rc == 3 and "security_data_scan" in out, "an agent clone walked under its old dir name is refused: " + out))
        rc, out = plan(src, t, "cloud-git-tree", "front-unity")
        res.append((rc == 0 and "PROMISOR=origin IDLE_MIN=60" in out and "front-unity.git" in out, "an agent clone uses origin on Gitea, idle-gated: " + out))
        rc, out = plan(src, t, "cloud-git-tree", "front")
        res.append((rc == 3 and "Gitea base" in out, "an agent clone with origin on GitHub is refused: " + out))
        rc, out = plan(src, t, "other_vol", "cloudy-a-docs")
        res.append((rc == 3, "an undeclared volume is refused: " + out))
    with tempfile.TemporaryDirectory() as t:
        world(t, scan=[{"path": "~/git/cloud-t-infra"}, {"path": "~/git/cloudy-a-docs"}])
        rc, out = plan(src, t, "octocode_repos", "cloudy-a-docs")
        res.append((rc == 3, "a NEW repo_scan entry is excluded with no other edit: " + out))
    with tempfile.TemporaryDirectory() as t:
        world(t)
        os.remove(os.path.join(t, "octocode_repos", "_data", "_git-repos-master", "0_registry", "repos.json"))
        rc, out = plan(src, t, "octocode_repos", "cloudy-a-docs")
        res.append((rc == 3 and "unreadable" in out, "an unreadable source refuses everything: " + out))
    with tempfile.TemporaryDirectory() as t:
        world(t, scan=[])
        rc, out = plan(src, t, "octocode_repos", "cloudy-a-docs")
        res.append((rc == 3, "an empty repo_scan refuses everything: " + out))
    if not quiet:
        for ok, msg in res:
            check(ok, msg)
    return all(ok for ok, _ in res)


MUTANTS = [
    ("private skip removed", "if d in private.split() or name in private.split():", "if False:"),
    ("registry renames ignored", "current.add(nm)", "pass"),
    ("scan_history flag ignored", 'if r.get("scan_history", True)', ""),
    ("unreadable sources treated as no walkers", 'refuse("history-walker sources unreadable (%s)" % e.__class__.__name__)', "return set()"),
    ("empty repo_scan accepted", 'refuse("repo_scan lists no repos: cannot derive the history-walker exclude list")', "pass"),
    ("agent origin check removed", 'if not origin.startswith(base + "/"):', "if False:"),
    ("octocode promisor on origin", 'url, promisor, idle = "%s/%s.git" % (base, name), "gitea", ""', 'url, promisor, idle = origin, "origin", ""'),
    ("agent clones not idle-gated", 'url, promisor, idle = origin, "origin", "60"', 'url, promisor, idle = origin, "origin", ""'),
]
check(suite(SRC), "all plan cases green on the real helper")
for name, a, b in MUTANTS:
    check(a in SRC and not suite(SRC.replace(a, b), quiet=True), "PROVEN RED  " + name)

# #2239 cond 5 (Fable): the security_data_scan run (a history walker over octocode_repos) carries the readers'
# transport block, the very pairs user-ai_cloud-cgc-pub-mcp declares in runtime.octocode.git_reader_env.
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
want = json.load(open(os.path.join(REPO, "user-ai_cloud-cgc-pub-mcp", "build.json")))["runtime"]["octocode"]["git_reader_env"]
check(want == {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "protocol.allow", "GIT_CONFIG_VALUE_0": "never", "GIT_ALLOW_PROTOCOL": "none"},
      "the readers' declared block is protocol.allow=never (command scope) + GIT_ALLOW_PROTOCOL=none")
dag = open(os.path.join(HERE, "security_data_scan.yaml")).read()
i = dag.index("      docker run ")
scan = dag[i:dag.index("        bash src/build.sh sec\n", i)]
check("-v octocode_repos:/repos:ro" in scan, "security_data_scan's scan run is the one that reads octocode_repos")
check(all(("-e %s=%s" % (k, v)) in scan for k, v in want.items()), "security_data_scan's scan run carries every pair of the reader block")
check("GIT_CONFIG_KEY_1" not in scan and "GIT_NO_LAZY_FETCH=0" not in scan, "... and nothing that widens or undoes it")
sys.exit(1 if fails else 0)
