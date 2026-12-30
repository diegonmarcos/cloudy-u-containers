#!/usr/bin/env python3
"""Guard (#2492): lib/repo-clone-cleanup.sh removes only what has a copy elsewhere. Runs it on temporary directories: a
dry run changes nothing; a seeded cache, an empty workspace repository and a clean clone go (the last two archived);
an unseeded or incomplete cache, a repository with a commit and a clone with local work stay. Mutants turn it red.
Run: python3 src/dags/test_ops_repo-clone-cleanup.py   (exit 0 = pass)"""
import os, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "lib", "repo-clone-cleanup.sh")).read()
ENV = dict(os.environ, GIT_CONFIG_GLOBAL="/dev/null", GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@x",
           GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@x")


def git(*a):
    subprocess.run(["git", *a], env=ENV, check=True, capture_output=True)


def put(path, text="x\n"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w").write(text)


def tree(v):
    git("init", "-q", "-b", "main", v + "/seed")
    put(v + "/seed/a")
    put(v + "/seed/.gitignore", "*.local\n")
    git("-C", v + "/seed", "add", ".")
    git("-C", v + "/seed", "commit", "-qm", "s")
    for name in ("clean", "dirty", "ignored", "ahead"):
        git("clone", "-q", v + "/seed", v + "/antigravity/git/" + name)
    put(v + "/antigravity/git/dirty/a", "changed\n")
    put(v + "/antigravity/git/ignored/notes.local")
    git("-C", v + "/antigravity/git/ahead", "commit", "-qm", "local", "--allow-empty")
    git("init", "-q", v + "/openclaw/workspace")
    put(v + "/hermes-data/toolchain/sdk/f")
    put(v + "/cache-toolchain/sdk/f")
    put(v + "/cache-toolchain/.seeded")
    put(v + "/hermes-data/nixroot/store/f")
    put(v + "/cache-nixroot/.seeded")  # seeded, but the store is missing
    put(v + "/hermes-data/state.db")


def run(script, apply, prepare=None):
    """-> (exit, the watched paths that were lost, the archives written)"""
    with tempfile.TemporaryDirectory() as t:
        v, bk = t + "/v", t + "/bk"
        tree(v)
        if prepare:
            prepare(v)
        watched = ["hermes-data/toolchain/sdk", "hermes-data/toolchain", "hermes-data/nixroot/store", "hermes-data/state.db",
                   "cache-toolchain/sdk", "openclaw/workspace/.git", "antigravity/git/clean", "antigravity/git/dirty",
                   "antigravity/git/ignored", "antigravity/git/ahead"]
        r = subprocess.run(["sh", "-s", "--", apply], input=script, env=dict(ENV, ROOT=v, BACKUP=bk), text=True, capture_output=True)
        lost = {p for p in watched if not os.path.exists(v + "/" + p)}
        return r.returncode, lost, sorted(os.listdir(bk)) if os.path.isdir(bk) else []


def commit_in_openclaw(v):
    git("-C", v + "/openclaw/workspace", "commit", "-qm", "memory", "--allow-empty")


GONE = {"hermes-data/toolchain/sdk", "openclaw/workspace/.git", "antigravity/git/clean"}


def failures(script):
    bad = []
    if run(script, "no") != (0, set(), []):
        bad.append("a dry run changed something")
    got = run(script, "yes")
    if got != (0, GONE, ["antigravity-clean.tgz", "openclaw-workspace-git.tgz"]):
        bad.append("apply: %s" % (got,))
    if "openclaw/workspace/.git" in run(script, "yes", commit_in_openclaw)[1]:
        bad.append("a repository with history was removed")
    return bad


got = failures(SRC)
for f in got:
    print("FAIL: " + f)
MUTANTS = {
    "APPLY ignored": ('[ "$APPLY" = yes ] || return 0\n  find', 'find'),
    "cache completeness unchecked": ('[ -e "$new/$e" ] ||', 'true ||'),
    "local work ignored": ('[ -z "$status$stash$ahead" ] ||', 'true ||'),
    "ignored files forgotten": (" --porcelain --ignored", " --porcelain"),
    "history ignored": ('[ "$n" = 0 ] ||', 'true ||'),
    "no archive": ('archive "$r" "antigravity-$name"', 'true'),
}
for name, (old, new) in MUTANTS.items():
    ok = old in SRC and bool(failures(SRC.replace(old, new, 1)))
    print(("ok:   " if ok else "FAIL: ") + "mutant %s is red" % name)
    if not ok:
        got.append(name)
sys.exit(1 if got else 0)
