#!/usr/bin/env python3
"""#2239 lib/git-partial-sync.sh (ops_git-sync): new-clone order, per-run fetch, weekly resolve check with
backfill. Real git fixtures: one bare repo plays GitHub (origin), one plays Gitea (promisor, allows filter).
  new          blobless: history blobs absent, HEAD blobs local, origin unfiltered, gitea the promisor
  behind       gitea behind GitHub: the new commit comes from origin, HEAD complete
  gitea down   a full clone, no promisor left behind
  "-"          (private / history walker / refused plan) a full clone
  existing     a blobless clone follows origin/main
  resolve      clean: ok, nothing fetched; gitea rewrote history: the blobs are backfilled from origin;
               neither serves them: UNRESOLVABLE, exit 1; promisor unreachable: exit 1; full clones ignored
Then the plan's --new refusals, the DAG wiring, and every guard proven red by a mutant.
Run: python3 src/dags/test_git-partial-sync.py   (exit 0 = pass)"""
import os, re, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = open(os.path.join(HERE, "lib", "git-partial-sync.sh")).read()
ENV = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
           GIT_COMMITTER_EMAIL="t@t", GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_SYSTEM="/dev/null",
           GIT_TERMINAL_PROMPT="0")


def git(cwd, *a, ok=True):
    r = subprocess.run(["git", "-C", cwd] + list(a), capture_output=True, text=True, env=ENV)
    if ok and r.returncode:
        raise RuntimeError("git %s: %s" % (" ".join(a), r.stderr))
    return r.stdout.strip()


def has(repo, oid):
    return subprocess.run(["git", "-c", "protocol.allow=never", "-C", repo, "cat-file", "-e", oid],
                          capture_output=True, env=ENV).returncode == 0


def commit(seed, text):
    open(os.path.join(seed, "big.txt"), "w").write((text + "\n") * 4000)
    git(seed, "add", "-A")
    git(seed, "commit", "-q", "-m", text)
    return git(seed, "rev-parse", "HEAD:big.txt")


def bare(t, name, seed):
    p = os.path.join(t, name)
    git(t, "clone", "-q", "--bare", seed, p)
    git(p, "config", "uploadpack.allowFilter", "true")
    git(p, "config", "uploadpack.allowAnySHA1InWant", "true")
    return p


def fixture(t):
    seed = os.path.join(t, "seed")
    git(t, "init", "-q", "-b", "main", seed)
    old = [commit(seed, "v%d" % i) for i in range(3)]
    return seed, bare(t, "github.git", seed), bare(t, "gitea.git", seed), old


def run(script, t, *a):
    p = os.path.join(t, "s.sh")
    open(p, "w").write(script)
    r = subprocess.run(["sh", p] + list(a), capture_output=True, text=True, env=ENV)
    return r.returncode, r.stdout + r.stderr


def suite(script):
    """Returns the list of failed cases."""
    bad = []

    def check(ok, msg):
        if not ok:
            bad.append(msg)

    with tempfile.TemporaryDirectory() as t:
        seed, hub, tea, old = fixture(t)
        root = os.path.join(t, "vol")
        os.makedirs(root)
        c = os.path.join(root, "new")
        u = lambda p: "file://" + p
        rc, out = run(script, t, "sync", c, u(hub), u(tea))
        check(rc == 0 and git(c, "config", "--get", "extensions.partialclone", ok=False) == "gitea", "new: not blobless " + out)
        check(not has(c, old[0]) and has(c, old[-1]), "new: history blob local or HEAD blob missing")
        check(git(c, "config", "--get", "remote.origin.promisor", ok=False) == "", "new: origin is a promisor")
        rc, out = run(script, t, "resolve", root)
        check(rc == 0 and "no longer advertised 0," in out and not has(c, old[0]), "resolve clean: " + out)

        new = commit(seed, "v3")
        git(seed, "push", "-q", hub, "main")          # gitea is now behind
        rc, out = run(script, t, "sync", c, u(hub), u(tea))
        check(rc == 0 and has(c, new) and open(os.path.join(c, "big.txt")).read().startswith("v3"), "existing: " + out)
        b = os.path.join(root, "behind")
        rc, out = run(script, t, "sync", b, u(hub), u(tea))
        check(rc == 0 and has(b, new) and git(b, "rev-parse", "HEAD") == git(seed, "rev-parse", "HEAD"), "behind: " + out)
        shutil.rmtree(b)

        d = os.path.join(root, "down")
        rc, out = run(script, t, "sync", d, u(hub), u(os.path.join(t, "nothing.git")))
        check(rc == 0 and git(d, "config", "--get", "extensions.partialclone", ok=False) == "" and has(d, old[0]), "gitea down: " + out)
        f = os.path.join(root, "full")
        rc, out = run(script, t, "sync", f, u(hub), "-")
        check(rc == 0 and has(f, old[0]) and git(f, "remote") == "origin", '"-": ' + out)

        # gitea rewrites its history and prunes: the old blobs are only on origin now
        other = os.path.join(t, "other")
        git(t, "init", "-q", "-b", "main", other)
        commit(other, "rewritten")
        git(other, "push", "-q", "-f", tea, "main")
        git(tea, "gc", "-q", "--prune=now")
        rc, out = run(script, t, "resolve", root)
        check(rc == 0 and has(c, old[0]) and has(c, old[1]) and "UNRESOLVABLE" not in out, "resolve backfill: " + out)
        check("2 partial" not in out and "1 partial clone(s)" in out, "resolve: full clones not ignored " + out)

        # a second clone whose blobs nobody serves any more
        g = os.path.join(root, "lost")
        git(t, "clone", "-q", "--filter=blob:none", "--origin", "gitea", u(hub), g)
        git(g, "remote", "add", "origin", u(os.path.join(t, "nothing.git")))
        git(g, "remote", "set-url", "gitea", u(tea))
        git(g, "config", "core.repositoryformatversion", "1")
        git(g, "config", "extensions.partialclone", "gitea")
        rc, out = run(script, t, "resolve", root)
        check(rc == 1 and "UNRESOLVABLE " + old[0] in out, "resolve unresolvable: rc=%d %s" % (rc, out))
        shutil.rmtree(g)

        os.rename(tea, tea + ".off")
        rc, out = run(script, t, "resolve", root)
        check(rc == 1 and "unreachable" in out, "resolve promisor down: rc=%d %s" % (rc, out))
    return bad


fails = 0


def check(ok, msg):
    global fails
    print(("ok   " if ok else "FAIL ") + msg)
    fails += 0 if ok else 1


bad = suite(SCRIPT)
check(not bad, "fixtures: %s" % bad)

MUTANTS = {
    "no promisor filter": ("config remote.gitea.partialclonefilter blob:none", "config remote.gitea.tagopt --tags"),
    "no full fallback": ('  git clone -q "$2" "$1"\n}', "  :\n}"),
    "failed clone kept": ('    rm -rf "$1"\n', ""),
    "no backfill": ('git -C "$d" cat-file -p "$o" >/dev/null 2>&1 < /dev/null \\\n      || git -C "$d" fetch -q --no-write-fetch-head origin "$o" >/dev/null 2>&1 < /dev/null', ":"),
    "no origin backfill": ('git -C "$d" fetch -q --no-write-fetch-head origin "$o" >/dev/null 2>&1 < /dev/null', ":"),
    "unresolvable passes": ('  [ "$n" = "$risk" ]\n', "  true\n"),
    "promisor down passes": ('rm -rf "$W"; return 1; }', 'rm -rf "$W"; return 0; }'),
    "existing not reset": ("&& git -C \"$1\" reset -q --hard origin/main", ""),
    "full clones resolved": ('[ -d "$r/.git" ] && [ -n "$(git -C "$r" config --get extensions.partialclone)" ] || continue', '[ -d "$r/.git" ] || continue'),
}
for name, (a, b) in MUTANTS.items():
    check(a in SCRIPT and suite(SCRIPT.replace(a, b, 1)), "mutant red: " + name)

# the plan's --new refusals come from the same sources as the conversion
sys.argv = ["x"]
ns = {"__name__": "plan"}
exec(open(os.path.join(HERE, "lib", "git-partial-plan.py")).read(), ns)
ns["history_excludes"] = lambda: {"cloud-t-infra", "cloudy-t-infra"}


def plan(d, name):
    import contextlib, io
    o = io.StringIO()
    with contextlib.redirect_stdout(o):
        try:
            ns["new_clone"]([d, name, "http://g/diego/", "cloud-me-pvt-data"])
        except SystemExit:
            pass
    return o.getvalue().strip()


check(plan("CG-circus", "CG-circus") == "URL=http://g/diego/CG-circus.git", "plan --new: gitea url")
check(plan("cloud-me-pvt-data", "cloud-me-pvt-data").startswith("REFUSE"), "plan --new: private refused")
check(plan("cloudy-t-infra", "cloudy-t-infra").startswith("REFUSE"), "plan --new: history walker refused")

sync = open(os.path.join(HERE, "ops_git-sync.yaml")).read()
conv = open(os.path.join(HERE, "ops_git-partial-convert.yaml")).read()
for k in ("GITEA_BASE", "PRIVATE_SKIP"):
    a, b = (re.search(r"- %s: (.*?)(?:\s+#.*)?$" % k, y, re.M).group(1) for y in (sync, conv))
    check(a == b, "ops_git-sync %s equals the conversion's" % k)
for s in ("-s -- sync /repos/$DIR", "-s -- resolve /repos", "-s -- resolve /v", "--user 10001:10001", "--new '$DIR'", "-mtime -7"):
    check(s in sync, "DAG wiring: " + s)
sys.exit(1 if fails else 0)
