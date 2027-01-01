#!/usr/bin/env python3
"""#2202 sync_secrets: the encrypted mirror, each rule proven, each with its opposite, against a fake source tree and a local bare repo
(no network, no real credential, no decryption).
  P  engine path missing -> exit 2 and a clear 'engine path missing' message (not a bare 127)
  C  a changed file is mirrored and ONE commit is made and pushed; an unchanged run makes no commit
  V  an empty file, a file without SOPS metadata, or a non-mapping fails the run and nothing is pushed
  S  the mirror never shrinks (fewer sources than the mirror holds -> refused)
  N  nothing but names and counts is printed: no ENC[ value ever reaches the log
  G  #2413 the shallow source clones keep no superseded history: after hourly fetches the old blobs are gone, HEAD is intact
  D  the DAG declares the vault mirror, the engine path, the script, failure-only mail
Each rule runs again on a planted mutation of the script and must turn red.     Run: python3 src/dags/test_sync_secrets.py"""
import os, shutil, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = open(os.path.join(HERE, "lib", "sync-secrets.sh")).read()
DAG = yaml.safe_load(open(os.path.join(HERE, "sync_secrets.yaml")))
ENC = "k: ENC[AES256_GCM,data:abc,iv:x]\nsops:\n  version: 3.9.0\n"

def sh(cmd, cwd=None, env=None):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)

def world(files=None, engine=True, sources=0):
    w = tempfile.mkdtemp()
    src = os.path.join(w, "src"); b = os.path.join(src, "2_secrets/src/builds"); e = os.path.join(src, "2_secrets/src/engines")
    os.makedirs(b); os.makedirs(e)
    for n, c in (files if files is not None else {"a-secrets.yaml": ENC, "b-secrets.yaml": ENC}).items():
        open(os.path.join(b, n), "w").write(c)
    if engine:
        open(os.path.join(e, "secrets.sh"), "w").write('#!/bin/sh\ntouch "$2/ENGINE_RAN"\nexit 0\n'); os.chmod(os.path.join(e, "secrets.sh"), 0o755)
    for i in range(sources):
        os.makedirs(os.path.join(src, "b_infra/vm%d" % i)); open(os.path.join(src, "b_infra/vm%d/secrets.yaml" % i), "w").write(ENC)
    sh(["git", "init", "-q", "-b", "main"], cwd=src); sh(["git", "-c", "user.email=a@b", "-c", "user.name=t", "add", "-A"], cwd=src)
    sh(["git", "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "i"], cwd=src)
    bare = os.path.join(w, "mirror.git"); sh(["git", "init", "-q", "--bare", "-b", "main", bare])
    seed = os.path.join(w, "seed"); sh(["git", "clone", "-q", bare, seed])
    open(os.path.join(seed, "README"), "w").write("x"); sh(["git", "-C", seed, "add", "-A"])
    sh(["git", "-C", seed, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "seed"]); sh(["git", "-C", seed, "push", "-q", "origin", "HEAD:main"])
    return w, src, bare

def run(w, src, bare, script=None):
    p = os.path.join(w, "run.sh"); open(p, "w").write(script or SCRIPT)
    env = dict(os.environ, CLOUD_SOURCE_DIR=src, MIRROR_DIR=os.path.join(w, "mirror"), MIRROR_REPO=bare, MIRROR_PATH="Shared/secrets-mirror")
    return sh(["bash", p], env=env)

def commits(bare): return int(sh(["git", "-C", bare, "rev-list", "--count", "main"]).stdout.strip() or 0)

def checks(script):
    out = {}
    w, s, b = world(engine=False); r = run(w, s, b, script)
    out["P"] = r.returncode == 2 and "engine path missing" in r.stderr
    w, s, b = world(); n0 = commits(b); r1 = run(w, s, b, script); n1 = commits(b); r2 = run(w, s, b, script); n2 = commits(b)
    out["C"] = r1.returncode == 0 and n1 == n0 + 1 and r2.returncode == 0 and n2 == n1 and "nothing to commit" in r2.stdout
    out["N"] = "ENC[" not in (r1.stdout + r1.stderr + r2.stdout + r2.stderr)
    for key, bad in (("V1", {"a-secrets.yaml": ENC, "e-secrets.yaml": ""}), ("V2", {"a-secrets.yaml": ENC, "p-secrets.yaml": "k: plain\n"})):
        w, s, b = world(bad); n0 = commits(b); r = run(w, s, b, script)
        out[key] = r.returncode == 1 and commits(b) == n0 and "nothing was mirrored" in r.stderr
    # R: a declared retired file passes while empty; another empty file, or the retired one with plain content, still fails
    def retired(files):
        w, s, b = world(files)
        open(os.path.join(s, "2_secrets/build.json"), "w").write('{"retired_files": {"old-secrets.yaml": "why"}}')
        return run(w, s, b, script)
    ok = retired({"a-secrets.yaml": ENC, "old-secrets.yaml": ""})
    other = retired({"a-secrets.yaml": ENC, "old-secrets.yaml": "", "e-secrets.yaml": ""})
    filled = retired({"a-secrets.yaml": ENC, "old-secrets.yaml": "k: plain\n"})
    out["R"] = ok.returncode == 0 and "retired (declared): old-secrets.yaml" in ok.stdout and other.returncode == 1 and filled.returncode == 1
    w, s, b = world(); run(w, s, b, script)
    for f in ("b-secrets.yaml",): os.remove(os.path.join(s, "2_secrets/src/builds", f))
    n0 = commits(b); r = run(w, s, b, script)
    out["S"] = r.returncode == 1 and "would shrink" in r.stderr and commits(b) == n0
    # E: the engine runs only when the sources cover the tracked set (fewer sources would make it wipe the tracked files)
    w, s, b = world(sources=1); run(w, s, b, script); few = os.path.exists(os.path.join(s, "ENGINE_RAN"))
    w, s, b = world(sources=2); run(w, s, b, script); enough = os.path.exists(os.path.join(s, "ENGINE_RAN"))
    out["E"] = (not few) and enough
    # L (#2517): a vault laid out as Secrets/ gets the mirror there and Shared/ is not recreated
    w, s, b = world(); seed = os.path.join(w, "seed"); os.makedirs(os.path.join(seed, "Secrets"))
    open(os.path.join(seed, "Secrets/keep"), "w").write("x"); sh(["git", "-C", seed, "add", "-A"])
    sh(["git", "-C", seed, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "moved"]); sh(["git", "-C", seed, "push", "-q", "origin", "HEAD:main"])
    r = run(w, s, b, script)
    tree = sh(["git", "-C", b, "ls-tree", "-r", "--name-only", "main"]).stdout.split()
    out["L"] = r.returncode == 0 and "Secrets/secrets-mirror/a-secrets.yaml" in tree and not any(p.startswith("Shared/") for p in tree)
    return out

def dag_ok():
    st = {x["name"]: x for x in DAG["steps"]}; env = {k: v for e in DAG["env"] for k, v in e.items()}
    return (env["MIRROR_REPO"].endswith("cloud-me-pvt-vault.git") and env["ENGINE_REL"] == "2_secrets/src/engines/secrets.sh"
            and "lib/sync-secrets.sh" in st["sync-and-mirror"]["command"] and DAG["mail_on"] == {"failure": True, "success": False}
            and DAG["schedule"] == "0 * * * *" and "cloud-data" not in yaml.safe_dump(DAG))

def git(*a, cwd):
    return sh(["git", "-c", "user.email=a@b", "-c", "user.name=t"] + list(a), cwd=cwd)

def retention(command, config=()):
    """The DAG's own ensure-cloud-source step, run hourly against local origins whose file changes every time."""
    w = tempfile.mkdtemp(); origins = [os.path.join(w, n) for n in ("src-origin", "containers-origin")]
    for o in origins:
        sh(["git", "init", "-q", "-b", "main", o])
    def commit(i):
        for o in origins:
            open(os.path.join(o, "f"), "w").write("generation %d\n" % i); git("add", "-A", cwd=o); git("commit", "-qm", "c%d" % i, cwd=o)
    clone = os.path.join(w, "cloud-source")
    env = dict(os.environ, CLOUD_SOURCE_DIR=clone, CLOUD_SOURCE_REPO="file://" + origins[0], CONTAINERS_REPO="file://" + origins[1],
               GIT_CONFIG_COUNT=str(len(config)), **{k: v for i, (key, val) in enumerate(config)
                                                     for k, v in (("GIT_CONFIG_KEY_%d" % i, key), ("GIT_CONFIG_VALUE_%d" % i, val))})
    repos = (clone, os.path.join(clone, "a_solutions")); old = []
    for i in range(8):
        commit(i)
        r = sh(["bash", "-c", command], env=env)
        if r.returncode != 0:
            return False
        if i == 0:
            old = [git("rev-parse", "HEAD:f", cwd=d).stdout.strip() for d in repos]
    return all(git("cat-file", "-e", blob, cwd=d).returncode != 0 and open(os.path.join(d, "f")).read() == "generation 7\n"
               and git("fsck", "--full", cwd=d).returncode == 0 for d, blob in zip(repos, old))

ENSURE = next(x for x in DAG["steps"] if x["name"] == "ensure-cloud-source")["command"]

MUT = {
 "P": lambda s: s.replace('if [ ! -x "$ENGINE" ]', 'if false'),
 "C": lambda s: s.replace('if git -C "$MIRROR" diff --cached --quiet; then', 'if false; then'),
 "V1": lambda s: s.replace("bad=$((bad+1))", "bad=0"),
 "V2": lambda s: s.replace("bad=$((bad+1))", "bad=0"),
 "R": lambda s: s.replace('if [ ! -s "$f" ] && printf', 'if printf'),
 "S": lambda s: s.replace('if [ "$total" -lt "$existing" ]', 'if false'),
 "L": lambda s: s.replace('SUB="Secrets/${SUB#Shared/}"', ':'),
 "E": lambda s: s.replace('if [ "$sources" -ge "$tracked" ] && [ "$sources" -gt 0 ]', 'if true'),
 "N": lambda s: s.replace('echo "verified $total', 'cat "$BUILDS"/*.yaml; echo "verified $total'),
}
bad = 0
real = checks(SCRIPT)
real["D"] = dag_ok()
for k in ("P", "C", "V1", "V2", "R", "S", "E", "N", "L", "D"):
    print(("ok   " if real[k] else "FAIL ") + k); bad += 0 if real[k] else 1
# the same verdict with one pack per fetch and with git's own maintenance folding packs (newer git does by default)
real_g = retention(ENSURE, (("fetch.unpackLimit", "1"), ("maintenance.auto", "false"), ("gc.auto", "0"))) and retention(ENSURE)
print(("ok   " if real_g else "FAIL ") + "G"); bad += 0 if real_g else 1
for name, old, new in (("gc removed", "gc --prune=now --quiet", "status --short"), ("reflog kept", "reflog expire --expire=now --all", "reflog exists HEAD")):
    caught = old in ENSURE and not retention(ENSURE.replace(old, new))
    print(("ok   " if caught else "FAIL ") + f"mutant caught: G {name}"); bad += 0 if caught else 1
for k, m in MUT.items():
    caught = not checks(m(SCRIPT))[k]
    print(("ok   " if caught else "FAIL ") + f"mutant caught: {k}"); bad += 0 if caught else 1
sys.exit(1 if bad else 0)
