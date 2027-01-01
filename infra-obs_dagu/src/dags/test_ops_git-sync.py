#!/usr/bin/env python3
"""#2261 ops_git-sync: a repo that does not sync fails the run and is named in an alert (it reported success while
cloudy-u-android stayed stale on an LFS smudge error). The DAG's own step scripts run with a stand-in ssh and curl.
The second part is the LFS root cause, with real git-lfs: pointers whose objects the server does not have break a
checkout, unless the repo's .lfsconfig excludes their path.
Run: python3 src/dags/test_ops_git-sync.py   (needs yaml, git-lfs)"""
import os, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
DOC = yaml.safe_load(open(os.path.join(HERE, "ops_git-sync.yaml")))
STEPS = {s["name"]: s["command"] for s in DOC["steps"]}


def fail(msg):
    print("FAIL " + msg)
    sys.exit(1)


def stub(path, body):
    with open(path, "w") as f:
        f.write("#!/bin/sh\n" + body)
    os.chmod(path, 0o755)


def run(pull, notify, broken, was_open=False, refused="", plan_rc=3):
    """pull-repos then notify with three repos; `broken` names the one whose sync exits 1. Returns (rc, posts, log)."""
    with tempfile.TemporaryDirectory() as t:
        stub(f"{t}/ssh", f'case "$*" in *"/repos/{broken} "*) exit 1;; *"test -d "*"/{refused}/.git"*) exit 1;; '
                         f'*"--new "*) echo REFUSE; exit {plan_rc};; esac\nexit 0\n')
        stub(f"{t}/curl", f'echo "$*" >> {t}/posts\n')
        os.makedirs(f"{t}/lib")
        for n in ("git-partial-sync.sh", "git-partial-plan.py"):
            open(f"{t}/lib/{n}", "w").close()
        env = dict(os.environ, PATH=f"{t}:{os.environ['PATH']}", SSH=f"{t}/ssh", OCI_APPS="h", LIB=f"{t}/lib",
                   REPOS_VOLUME="v", GIT_IMAGE="i", NTFY_URL="http://n", GITEA_BASE="g", PRIVATE_SKIP="",
                   REPO_MAP="a:a b:b c:c", FAILED_LIST=f"{t}/failed", SYNC_RETRY_SECONDS="0")
        if was_open: open(f"{t}/failed.open", "w").close()
        a = subprocess.run(["sh", "-ec", pull], env=env, capture_output=True, text=True)
        b = subprocess.run(["sh", "-c", notify], env=env, capture_output=True, text=True)
        posts = open(f"{t}/posts").read() if os.path.exists(f"{t}/posts") else ""
        return (a.returncode, b.returncode), posts, a.stdout + b.stdout


rc, posts, log = run(STEPS["pull-repos"], STEPS["notify"], "b")
if rc != (0, 1): fail(f"one broken repo: pull goes on and notify fails the run, got {rc}\n{log}")
if "Git Sync FAILED" not in posts or " b " not in posts or "complete" in posts: fail("the alert must name b and not claim success: " + posts)
if "Syncing c" not in log: fail("the repos after the broken one were not synced")
rc, posts, log = run(STEPS["pull-repos"], STEPS["notify"], "none")
if rc != (0, 0) or posts: fail(f"all synced with nothing open: no post, got {rc} {posts}")
rc, posts, log = run(STEPS["pull-repos"], STEPS["notify"], "none", was_open=True)
if rc != (0, 0) or "FAILED" in posts or "complete" not in posts: fail(f"recovery after a failure, got {rc} {posts}")
silent = STEPS["notify"].replace('[ -f "$FAILED_LIST.open" ] || exit 0', ":")
assert silent != STEPS["notify"]
if not run(STEPS["pull-repos"], silent, "none")[1]: fail("mutant (success always posts) not caught")
if "/alert_resolve" not in posts or "/ops " in posts + " " or "/ops_backups" in posts: fail("#2348 a success goes to alert_resolve only: " + posts)
if "from-ops_backups" not in posts: fail("#2348 the success must still resolve the FAILED post: " + posts)
if "/ops_backups" not in run(STEPS["pull-repos"], STEPS["notify"], "b")[1]: fail("#2348 a failed sync must still alert")
rc, posts, log = run(STEPS["pull-repos"], STEPS["notify"], "none", refused="b")
if rc != (0, 0) or "Syncing c" not in log: fail(f"a new clone the planner refuses (exit 3) is cloned in full, the pass goes on, got {rc}\n{log}")
rc = run(STEPS["pull-repos"], STEPS["notify"], "none", refused="b", plan_rc=1)[0]
if rc[0] != 1: fail(f"an unexpected planner exit code fails the step, got {rc}")
mutant = STEPS["pull-repos"].replace("3) ;;", "*) ;;")
assert mutant != STEPS["pull-repos"]
if run(mutant, STEPS["notify"], "none", refused="b", plan_rc=1)[0][0] != 0: fail("mutant (any planner exit code = full clone) not caught")
mutant = STEPS["pull-repos"].replace('echo "$DIR" >> "$FAILED_LIST"; ', "")
assert mutant != STEPS["pull-repos"]
if run(mutant, STEPS["notify"], "b")[0] != (0, 0): fail("mutant not reproducing the swallowed failure")


def transient(pull):
    """b fails its first attempt only (a lost container, a pull race): it syncs on the retry and nothing is reported."""
    with tempfile.TemporaryDirectory() as t:
        stub(f"{t}/ssh", f'case "$*" in *"/repos/b "*) [ -e {t}/once ] || {{ : > {t}/once; exit 1; }};; esac\nexit 0\n')
        os.makedirs(f"{t}/lib")
        for n in ("git-partial-sync.sh", "git-partial-plan.py"):
            open(f"{t}/lib/{n}", "w").close()
        env = dict(os.environ, SSH=f"{t}/ssh", OCI_APPS="h", LIB=f"{t}/lib", REPOS_VOLUME="v", GIT_IMAGE="i", GITEA_BASE="g",
                   PRIVATE_SKIP="", REPO_MAP="a:a b:b c:c", FAILED_LIST=f"{t}/failed", SYNC_RETRY_SECONDS="0")
        subprocess.run(["sh", "-c", pull], env=env, capture_output=True, text=True, check=True)
        return open(f"{t}/failed").read().split()


if transient(STEPS["pull-repos"]) != []: fail("a one-off sync failure is reported as a failed repo")
once = STEPS["pull-repos"].replace("for try in 1 2; do", "for try in 2; do")
assert once != STEPS["pull-repos"]
if transient(once) != ["b"]: fail("mutant (no retry) not caught")


def lfs_checkout(lfsconfig):
    """Clone a repo holding one pointer whose object no server has; returns the clone's exit code."""
    with tempfile.TemporaryDirectory() as t:
        env = dict(os.environ, HOME=t, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0",
                   GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")

        def git(*a, check=True):
            r = subprocess.run(["git", *a], cwd=t, env=env, capture_output=True, text=True)
            if check and r.returncode: fail(f"git {a}: {r.stderr}")
            return r

        git("lfs", "install", "--skip-repo")
        git("init", "-q", "-b", "main", "src")
        os.makedirs(f"{t}/src/v/img")
        open(f"{t}/src/v/.gitattributes", "w").write("img/*.png filter=lfs diff=lfs merge=lfs -text\n")
        open(f"{t}/src/v/img/a.png", "w").write("version https://git-lfs.github.com/spec/v1\noid sha256:" + "a" * 64 + "\nsize 10\n")
        if lfsconfig:
            open(f"{t}/src/.lfsconfig", "w").write(lfsconfig)
        # commit the pointer as is (no clean filter): what a vendored tree without its objects holds
        git("-C", "src", "-c", "filter.lfs.clean=cat", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "add", "-A")
        git("-C", "src", "commit", "-qm", "seed")
        return git("clone", "-q", "src", "out", check=False).returncode


if lfs_checkout("") == 0: fail("a missing LFS object no longer breaks the checkout: the fixture proves nothing")
if lfs_checkout("[lfs]\n\tfetchexclude = v/**\n") != 0: fail("lfs.fetchexclude in .lfsconfig does not let the checkout through")
print("ok   ops_git-sync: a failed repo fails the run and is named; .lfsconfig fetchexclude passes absent LFS objects")
