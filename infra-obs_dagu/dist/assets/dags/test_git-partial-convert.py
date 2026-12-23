#!/usr/bin/env python3
"""#2239 D2-alt: lib/git-partial-convert.sh converts a full clone into a blob:none partial clone whose
promisor is the "gitea" remote, and never loses an object. Real git fixtures (a bare repo plays Gitea):
  clean        history-only blobs dropped, HEAD blobs local, refs/status/worktree equal, old blob
               refused with transports off and served by the promisor with them on
  unpushed     a local commit gitea does not have keeps its blobs
  stash        a stash keeps its blobs
  dirty        staged + unstaged + untracked changes: status and worktree identical, staged blob kept
  gitea down   promisor unreachable: KEEP, the repo is byte-for-byte unchanged
  rewrite      gitea history rewritten and pruned: the blobs only the old history had stay local
  dry run      the default writes nothing
Then every guard is proven red: each mutant of the script must fail at least one case.
Run: python3 src/dags/test_git-partial-convert.py   (exit 0 = pass)"""
import hashlib, os, re, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = open(os.path.join(HERE, "lib", "git-partial-convert.sh")).read()
ENV = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
           GIT_COMMITTER_EMAIL="t@t", GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_SYSTEM="/dev/null",
           GIT_TERMINAL_PROMPT="0", MIN_FREE_KB="0")
fails = 0


def check(ok, msg):
    global fails
    print(("ok   " if ok else "FAIL ") + msg)
    fails += 0 if ok else 1
    return ok


def git(cwd, *a, ok=True, env=None):
    r = subprocess.run(["git", "-C", cwd] + list(a), capture_output=True, text=True, env=env or ENV)
    if ok and r.returncode:
        raise RuntimeError("git %s: %s" % (" ".join(a), r.stderr))
    return r.stdout.strip()


def write(p, data):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write(data)


def snapshot(repo):
    """Everything a conversion must not change: refs, stash, status and worktree bytes."""
    h = hashlib.sha256()
    for root, dirs, files in os.walk(repo):
        dirs[:] = sorted(d for d in dirs if d != ".git")
        for f in sorted(files):
            p = os.path.join(root, f)
            h.update(p[len(repo):].encode() + open(p, "rb").read())
    return (git(repo, "for-each-ref", "--format=%(objectname) %(refname)"), git(repo, "stash", "list", "--format=%H"),
            git(repo, "status", "--porcelain=v2", "--untracked-files=all"), h.hexdigest())


def tree_bytes(gitdir):
    h = hashlib.sha256()
    for root, dirs, files in os.walk(gitdir):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(root, f)
            h.update(p.encode() + open(p, "rb").read())
    return h.hexdigest()


def has(repo, oid):
    r = subprocess.run(["git", "-c", "protocol.allow=never", "-C", repo, "cat-file", "-e", oid],
                       capture_output=True, env=ENV)
    return r.returncode == 0


def fixture(t):
    """gitea (bare, full mirror) + a full clone with 4 commits; each commit rewrites big.txt."""
    seed, bare, clone = os.path.join(t, "seed"), os.path.join(t, "gitea.git"), os.path.join(t, "clone")
    git(t, "init", "-q", "-b", "main", seed)
    old = []
    for i in range(4):
        write(os.path.join(seed, "big.txt"), ("version %d\n" % i) * 4000)
        write(os.path.join(seed, "keep.txt"), "stable\n")
        git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "c%d" % i)
        old.append(git(seed, "rev-parse", "HEAD:big.txt"))
    git(t, "clone", "-q", "--bare", seed, bare)
    git(t, "clone", "-q", "--no-local", bare, clone)
    return bare, clone, old


def run(script, clone, url, *extra):
    p = os.path.join(os.path.dirname(clone), "convert.sh")
    open(p, "w").write(script)
    r = subprocess.run(["sh", p, clone, url] + list(extra), capture_output=True, text=True, env=ENV, timeout=120)
    return r.returncode, r.stdout + r.stderr


def case_clean(script, t):
    bare, clone, old = fixture(t)
    url = "file://" + bare
    before = snapshot(clone)
    rc, out = run(script, clone, url, "--apply")
    ok = check(rc == 0 and "converted" in out, "clean: converted (rc=%d) %s" % (rc, out.strip()[-160:]))
    ok &= check(snapshot(clone) == before, "clean: refs, stash, status and worktree identical")
    ok &= check(git(clone, "config", "extensions.partialclone") == "gitea", "clean: promisor is the gitea remote")
    ok &= check(git(clone, "config", "--get", "remote.origin.promisor", ok=False) == "", "clean: origin stays without promisor")
    ok &= check(git(clone, "config", "remote.gitea.partialclonefilter") == "blob:none", "clean: gitea filter blob:none")
    ok &= check(has(clone, old[3]), "clean: the HEAD blob is local")
    ok &= check(not any(has(clone, o) for o in old[:3]), "clean: history-only blobs dropped")
    r = subprocess.run(["git", "-c", "protocol.allow=never", "-C", clone, "cat-file", "-p", old[0]],
                       capture_output=True, text=True, env=dict(ENV, GIT_TRACE="1"))
    ok &= check(r.returncode != 0 and "upload-pack" not in r.stderr,
                "clean: with transports refused an old blob is refused with no connection (GIT_TRACE)")
    ok &= check(git(clone, "cat-file", "-p", old[0]).startswith("version 0"), "clean: the promisor serves an old blob")
    ok &= check(subprocess.run(["git", "-C", clone, "fsck", "--no-progress"], capture_output=True, env=ENV).returncode == 0,
                "clean: fsck clean after a lazy fetch")
    return ok


def case_unpushed(script, t):
    bare, clone, _ = fixture(t)
    write(os.path.join(clone, "big.txt"), "local only 1\n" * 3000)
    git(clone, "commit", "-q", "-am", "local1")
    lost = git(clone, "rev-parse", "HEAD:big.txt")
    write(os.path.join(clone, "big.txt"), "local only 2\n" * 3000)
    git(clone, "commit", "-q", "-am", "local2")
    rc, out = run(script, clone, "file://" + bare, "--apply")
    return check(rc == 0 and has(clone, lost), "unpushed commit: its history blob stays local (rc=%d)" % rc)


def case_stash(script, t):
    bare, clone, _ = fixture(t)
    write(os.path.join(clone, "big.txt"), "stashed work\n" * 3000)
    git(clone, "stash", "-q")
    st = git(clone, "rev-parse", "stash@{0}:big.txt")
    rc, out = run(script, clone, "file://" + bare, "--apply")
    ok = check(rc == 0 and has(clone, st), "stash: the stash blob stays local (rc=%d)" % rc)
    return ok & check(git(clone, "stash", "list", "--format=%H") != "", "stash: the stash is still listed")


def case_dirty(script, t):
    bare, clone, _ = fixture(t)
    write(os.path.join(clone, "keep.txt"), "staged change\n")
    git(clone, "add", "keep.txt")
    staged = git(clone, "rev-parse", ":keep.txt")
    write(os.path.join(clone, "keep.txt"), "staged change\nplus unstaged\n")
    write(os.path.join(clone, "new.txt"), "untracked\n")
    before = snapshot(clone)
    rc, out = run(script, clone, "file://" + bare, "--apply")
    ok = check(rc == 0 and snapshot(clone) == before, "dirty tree: status and worktree identical (rc=%d)" % rc)
    return ok & check(has(clone, staged), "dirty tree: the staged blob stays local")


def case_gitea_down(script, t):
    bare, clone, _ = fixture(t)
    gd = os.path.join(clone, ".git")
    before = tree_bytes(gd)
    rc, out = run(script, clone, "file://" + os.path.join(t, "stopped.git"), "--apply")
    ok = check(rc == 3 and "unreachable" in out, "gitea stopped: KEEP (rc=%d) %s" % (rc, out.strip()[-120:]))
    return ok & check(tree_bytes(gd) == before, "gitea stopped: .git byte-for-byte unchanged")


def case_rewrite(script, t):
    bare, clone, old = fixture(t)
    # gitea's main is rewritten (a new root with only the last content) and the old history pruned
    w = os.path.join(t, "rw")
    git(t, "clone", "-q", bare, w)
    git(w, "checkout", "-q", "--orphan", "new")
    git(w, "commit", "-q", "-m", "rewritten")
    git(w, "push", "-q", "-f", "origin", "new:main")
    git(bare, "reflog", "expire", "--expire=now", "--all")
    git(bare, "gc", "-q", "--prune=now")
    check(not has(bare, old[0]), "rewrite: the old history is really gone from gitea (fixture)")
    rc, out = run(script, clone, "file://" + bare, "--apply")
    ok = check(rc == 3 and all(has(clone, o) for o in old), "rewrite + prune, tip not fetched: KEEP, every old blob local (rc=%d)" % rc)
    git(clone, "fetch", "-q", "origin")          # the clone now has the rewritten tip, its main keeps the old history
    rc, out = run(script, clone, "file://" + bare, "--apply")
    return ok & check(rc == 0 and all(has(clone, o) for o in old), "rewrite + prune, tip fetched: every old blob stays local (rc=%d)" % rc)


KEEP_HOLE = ("--indexed-objects --not $(cat \"$S/tips\")", "--indexed-objects --not --all")


def case_keep_hole(script, t):
    """Second line of defense: even with a hole in the keep set, the promisor proof refuses the drop."""
    bare, clone, _ = fixture(t)
    write(os.path.join(clone, "big.txt"), "local only\n" * 3000)
    git(clone, "commit", "-q", "-am", "local")
    write(os.path.join(clone, "big.txt"), "local only again\n" * 3000)
    git(clone, "commit", "-q", "-am", "local2")
    lost = git(clone, "rev-parse", "HEAD~1:big.txt")
    rc, out = run(script.replace(*KEEP_HOLE), clone, "file://" + bare, "--apply")
    return check(rc == 3 and "not reachable" in out and has(clone, lost),
                 "keep-set hole: the promisor proof refuses the drop (rc=%d)" % rc)


# each fault trips exactly one proof, so each proof is proven red on its own
FAULTS = [("worktree bytes changed, same size and mtime (status blind)",
           'cp -p "$R/keep.txt" "$S/k" && printf STABLE"\\n" > "$R/keep.txt" && touch -r "$S/k" "$R/keep.txt"'),
          ("ref moved", 'git -C "$R" update-ref refs/heads/moved HEAD~1'),
          ("status changed, worktree bytes equal", 'git -C "$R" rm -q --cached keep.txt')]


def case_faults(script, t):
    """A fault after the repack fails its proof and restores a full clone (refs, stash, status, worktree, held pack)."""
    ok = True
    for i, (name, inject) in enumerate(FAULTS):
        d = os.path.join(t, str(i)); os.makedirs(d)
        bare, clone, old = fixture(d)
        git(clone, "config", "core.trustctime", "false")   # stat cache trusts size+mtime: only the checksum sees fault 0
        os.utime(os.path.join(clone, "keep.txt"), (1577836800, 1577836800))   # not racy against the index
        git(clone, "update-index", "-q", "--really-refresh")
        rc, out = run(script.replace("$G prune-packed\n", "$G prune-packed\n" + inject + "\n", 1), clone, "file://" + bare, "--apply")
        ok &= check(rc == 3 and "restored" in out and all(has(clone, o) for o in old)
                    and git(clone, "config", "--get", "extensions.partialclone", ok=False) == "",
                    "fault %s: refused and restored to a full clone (rc=%d) %s" % (name, rc, out.strip()[-100:]))
    return ok


def case_dry(script, t):
    bare, clone, _ = fixture(t)
    gd = os.path.join(clone, ".git")
    before = tree_bytes(gd)
    rc, out = run(script, clone, "file://" + bare)
    ok = check(rc == 0 and "DRY-RUN" in out and "proven" in out, "dry run: proven, nothing changed (rc=%d)" % rc)
    return ok & check(tree_bytes(gd) == before, "dry run: .git byte-for-byte unchanged")


CASES = [case_clean, case_unpushed, case_stash, case_dirty, case_gitea_down, case_rewrite, case_dry, case_keep_hole, case_faults]


def suite(script, quiet=False):
    global fails
    saved, okall = fails, True
    for c in CASES:
        with tempfile.TemporaryDirectory() as t:
            if quiet:
                devnull = open(os.devnull, "w"); so = sys.stdout; sys.stdout = devnull
            try:
                okall &= bool(c(script, t))
            except Exception as e:  # a crash is a failure, never a pass
                okall = False
            finally:
                if quiet:
                    sys.stdout = so
    if quiet:
        fails = saved
    return okall


MUTANTS = [
    ("local-only objects no longer kept", "--indexed-objects --not $(cat \"$S/tips\")", "--indexed-objects"),
    ("stash and reflogs not kept", "--all --reflog --indexed-objects", "--branches --indexed-objects"),
    ("index blobs not kept (both sources)", [("--all --reflog --indexed-objects", "--all --reflog"),
                                             ("$G ls-files -s | awk '{print $2}'", ":")]),
    ("promisor reachability proof removed", '[ "$NP" = 0 ] ||', "true ||"),
    ("unreachable promisor treated as reachable", "git ls-remote --heads --tags \"$URL\" > \"$S/adv\" 2>\"$S/adv.err\"",
     "git ls-remote --heads --tags \"$URL\" > \"$S/adv\" 2>\"$S/adv.err\"; true"),
    ("drop set proven against every local ref instead of the advertised tips",
     "$G rev-list --objects $(cat \"$S/tips\")", "$G rev-list --objects --all"),
    ("dry run applies", '[ "$MODE" != --apply ]', "false"),
    ("worktree checksum proof removed", 'tree_sum | cmp -s - "$S/tree.before" || restore', "true || restore"),
    ("refs proof removed", 'cmp -s - "$S/refs.before" || restore', 'true || restore'),
    ("status proof removed", 'cmp -s - "$S/status.before" || restore', 'true || restore'),
    ("restore does not return the holding pack", 'cp -p "$f" "$gd/objects/pack/" ||', 'true ||'),
    ("promisor set on origin", 'extensions.partialclone "$P"', "extensions.partialclone origin"),
]

ok = suite(SCRIPT)
check(ok, "all fixture cases green on the real script")
for m in MUTANTS:
    name, reps = m[0], (m[1] if isinstance(m[1], list) else [(m[1], m[2])])
    mutated = SCRIPT
    for a, b in reps:
        if a not in mutated:
            break
        mutated = mutated.replace(a, b)
    else:
        check(not suite(mutated, quiet=True), "PROVEN RED  " + name)
        continue
    check(False, "mutant anchor missing: " + name)
sys.exit(1 if fails else 0)
