#!/usr/bin/env python3
"""Guard (#2437): lib/private-repo-jobs.sh `backlog` does what the former backlog-build job did (build, metadata test,
commit "backlog: regenerate site", push), marks the commit Local-Verified, is idempotent, and pushes nothing when the build
or the test is red. Runs the script against a local bare repo. Each rule is also turned red by a mutant of the script.
Run: python3 src/dags/test_ops_private-repo-jobs.py   (exit 0 = pass)"""
import os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "lib", "private-repo-jobs.sh")).read()
BUILD = "set -e\ncat src.txt > index.html\n"


def run(cmd, cwd=None, env=None):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)


def scenario(script, build=BUILD, test="true\n", behind=False):
    """-> (exit of run 1, exit of run 2, published index.html or None, tip message, commits)"""
    with tempfile.TemporaryDirectory() as t:
        # GIT_BASE plays Gitea (a pull mirror), PUSH_BASE plays GitHub
        env = dict(os.environ, NO_APK="1", WORK=t + "/work", GIT_BASE="file://" + t + "/gitea",
                   PUSH_BASE="file://" + t + "/remote", GIT_CONFIG_GLOBAL="/dev/null",
                   GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@x", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@x")
        os.makedirs(t + "/work")
        bare, seed = t + "/remote/cloud-me-pvt-tasks.git", t + "/seed"
        run(["git", "init", "-q", "--bare", "-b", "main", bare], env=env)
        run(["git", "clone", "-q", bare, seed], env=env)
        os.makedirs(seed + "/4___ASSETS___/4.1.Bin")
        for name, body in (("build-root-index.sh", build), ("test-backlog-metadata.sh", test)):
            open(seed + "/4___ASSETS___/4.1.Bin/" + name, "w").write(body)
        open(seed + "/src.txt", "w").write("ticket\n")
        for c in (["add", "."], ["commit", "-qm", "seed"], ["push", "-q", "origin", "HEAD:main"]):
            run(["git"] + c, cwd=seed, env=env)
        mirror = t + "/gitea/cloud-me-pvt-tasks.git"
        run(["git", "clone", "-q", "--mirror", bare, mirror], env=env)
        if behind:
            for c in (["commit", "-qm", "newer", "--allow-empty"], ["push", "-q", "origin", "HEAD:main"]):
                run(["git"] + c, cwd=seed, env=env)
        open(t + "/job.sh", "w").write(script)
        a = run(["sh", t + "/job.sh", "backlog"], env=env).returncode
        run(["git", "-C", mirror, "remote", "update"], env=env)  # the mirror catches up between runs
        b = run(["sh", t + "/job.sh", "backlog"], env=env).returncode
        # what was cloned came from Gitea, the push went to GitHub
        origin = run(["git", "-C", t + "/work/cloud-me-pvt-tasks", "remote", "get-url", "origin"], env=env).stdout.strip()
        if origin != "file://" + mirror:
            a = a or 99
        page = run(["git", "-C", bare, "show", "main:index.html"], env=env)
        msg = run(["git", "-C", bare, "log", "-1", "--format=%B", "main"], env=env).stdout
        n = run(["git", "-C", bare, "rev-list", "--count", "main"], env=env).stdout.strip()
        return a, b, page.stdout if page.returncode == 0 else None, msg, n


def failures(script):
    bad = []
    a, b, page, msg, n = scenario(script)
    if (a, b) != (0, 0): bad.append("green run exits %s" % ((a, b),))
    if page != "ticket\n": bad.append("generated page not pushed")
    if not msg.startswith("backlog: regenerate site") or "\nLocal-Verified: backlog-metadata" not in msg: bad.append("commit message / trailer")
    if n != "2": bad.append("not idempotent: %s commits" % n)
    for label, kw in (("red test", {"test": "false\n"}), ("red build", {"build": "false\n"})):
        a, _, page, _, n = scenario(script, **kw)
        if a == 0 or page is not None or n != "1": bad.append(label + " still publishes or passes")
    a, b, page, _, n = scenario(script, behind=True)
    if (a, b) != (0, 0) or page != "ticket\n" or n != "3": bad.append("a lagging mirror stops the build: %s %s" % ((a, b), n))
    yaml = open(os.path.join(HERE, "ops_private-repo-jobs.yaml")).read()
    if "private-repo-jobs:/work" in yaml or yaml.count("--tmpfs /work") != 2: bad.append("the clones are kept in a volume")
    if '"${GIT_BASE:-http://10.0.0.6:3002/diego}"' not in script: bad.append("the default clone source is not Gitea")
    return bad


got = failures(SRC)
for f in got:
    print("FAIL: " + f)
MUTANTS = {
    "test step dropped": ("    bash 4___ASSETS___/4.1.Bin/test-backlog-metadata.sh\n", ""),
    "trailer dropped": (' -m "Local-Verified: backlog-metadata"', ""),
    "errors ignored": ("set -eu\n", "set -u\n"),
    "no push": ("git push -q origin HEAD:main", "true"),
    "clone from GitHub": ('"$GIT_BASE/cloud-me-pvt-tasks.git"', '"$PUSH_BASE/cloud-me-pvt-tasks.git"'),
    "lagging mirror ignored": ('      git fetch -q --depth 1 "$PUSH_BASE/cloud-me-pvt-tasks.git" main\n', "      :\n"),
}
for name, (old, new) in MUTANTS.items():
    ok = old in SRC and bool(failures(SRC.replace(old, new, 1)))
    print(("ok:   " if ok else "FAIL: ") + "mutant %s is red" % name)
    if not ok:
        got.append(name)
sys.exit(1 if got else 0)
