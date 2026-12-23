#!/usr/bin/env python3
"""#2241: no git remote URL in the fleet carries credentials. Covers the scanner/scrubber on fixtures (with mutants), the two
DAGs, the declared clone roots, and the sources of this repo that clone. Run: python3 src/dags/test_git-remote-creds.py"""
import glob, os, re, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
SCRIPT = open(os.path.join(HERE, "lib", "git-remote-creds.sh")).read()
fails = 0
def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + str(info))); fails += 0 if ok else 1

S = "s3cr" + "3t"
BAD = {"x-access": "\turl = https://x-access-token:%s@github.com/o/r.git" % S, "bare-token": "\turl = https://%s@github.com/o/r.git" % S,
       "pushurl": "\tpushurl = https://u:%s@github.com/o/r.git" % S, "ssh-pass": "\turl = ssh://git:%s@host/o/r.git" % S,
       "quoted": '\turl = "HTTPS://u:%s@github.com/o/r.git"' % S}
CLEAN = ["\turl = https://github.com/o/r.git", "\turl = git@github.com:o/r.git", "\turl = ssh://git@host:2222/o/r.git",
         "\turl = https://host/o/a@b.git", "\temail = a@b.c"]

def run(script, mode, lines):
    d = tempfile.mkdtemp(); g = os.path.join(d, "repo", ".git"); os.makedirs(g)
    cfg = os.path.join(g, "config"); open(cfg, "w").write('[remote "origin"]\n' + "\n".join(lines) + "\n"); os.chmod(cfg, 0o664)
    ino = os.stat(cfg).st_ino
    r = subprocess.run(["sh", "-c", script, "sh", mode, d, "/nonexistent"], capture_output=True, text=True, timeout=60)
    st = os.stat(cfg)
    return r, open(cfg).read(), st.st_ino == ino and st.st_mode & 0o777 == 0o664, sorted(os.listdir(g))

def verdicts(script):
    """names of the behaviours that are wrong for `script` (empty = correct)"""
    wrong = []
    for n, l in BAD.items():
        r = run(script, "check", [l])[0]
        if r.returncode != 1 or "CRED " not in r.stdout or S in r.stdout + r.stderr: wrong.append("check " + n)
        r, out, same, files = run(script, "scrub", [l, "\tfetch = +refs/heads/*:refs/remotes/origin/*"])
        if r.returncode != 0 or S in out + r.stdout + r.stderr or "/o/r.git" not in out or "fetch = +refs" not in out or not same or files != ["config"]:
            wrong.append("scrub " + n)
    r, out, *_ = run(script, "check", CLEAN)
    if r.returncode != 0: wrong.append("false positive")
    if run(script, "scrub", CLEAN)[1] != '[remote "origin"]\n' + "\n".join(CLEAN) + "\n": wrong.append("scrub touched a clean file")
    if run(script, "check", ['[url "https://%s@github.com/"]' % S, "\tinsteadOf = https://github.com/"])[0].returncode != 1: wrong.append("insteadOf")
    return wrong

check("scanner and scrubber behave on the fixtures", verdicts(SCRIPT) == [], verdicts(SCRIPT))
empty = subprocess.run(["sh", "-c", SCRIPT, "sh", "check", tempfile.mkdtemp()], capture_output=True, text=True)
check("nothing to check is not a pass", empty.returncode == 2, empty.stdout)
for name, a, b in (("the guard sees no http userinfo", "$HTTP[^/\\\"[:space:]]*@|", "$HTTP[^/\\\"[:space:]]*%%|"),
                   ("a finding does not fail the run", '[ "$bad" -eq 0 ]', "true"),
                   ("the scrub writes nothing", '&& cat "$list.new" > "$f"', "&& true")):
    m = SCRIPT.replace(a, b)
    check("mutant is caught: " + name, m != SCRIPT and verdicts(m) != [], "mutation not applied or not detected")

roots = [l for l in open(os.path.join(HERE, "lib", "git-clone-roots.txt")).read().split("\n") if l and not l.startswith("#")]
check("/repos is a declared clone root", "/repos" in roots, roots)
for v in ("cloud-git-tree", "octocode_repos"):
    check("the shared clone volume %s is a declared root" % v, "/var/lib/docker/volumes/%s/_data" % v in roots, roots)
for f, mode in (("security_git-remote-creds.yaml", "check"), ("ops_git-remote-creds-scrub.yaml", "scrub")):
    d = yaml.safe_load(open(os.path.join(HERE, f)))
    c = d["steps"][0]["command"]
    check("%s runs the declared script in %s mode on the declared roots" % (f, mode),
          ("sh -s -- %s $ROOTS" % ("$MODE" if mode == "scrub" else mode)) in c and "git-remote-creds.sh" in c and "git-clone-roots.txt" in c)
    check("%s is %s" % (f, "scheduled" if mode == "check" else "one-shot (no schedule)"), ("schedule" in d) == (mode == "check"))

# the one-shot is a dry run unless APPLY=yes: run its step for real with a fake ssh that records the mode it was sent
scrub = yaml.safe_load(open(os.path.join(HERE, "ops_git-remote-creds-scrub.yaml")))
def step_mode(command, apply, remote_rc):
    d = tempfile.mkdtemp()
    open(os.path.join(d, "ssh"), "w").write('#!/bin/sh\necho "$*" >> "%s/argv"\ncat >/dev/null\nexit %d\n' % (d, remote_rc))
    os.chmod(os.path.join(d, "ssh"), 0o755)
    r = subprocess.run(["sh", "-c", command], capture_output=True, text=True, timeout=60,
                       env={"PATH": d + ":" + os.environ["PATH"], "APPLY": apply, "CREDS_LIB": os.path.join(HERE, "lib")})
    sent = open(os.path.join(d, "argv")).read()
    return ("scrub" if " -- scrub " in sent else "check" if " -- check " in sent else sent), r.returncode
def dry_ok(c):
    return (step_mode(c, "no", 1) == ("check", 0) and step_mode(c, "no", 2) == ("check", 2)
            and step_mode(c, "yes", 0) == ("scrub", 0) and step_mode(c, "yes", 1) == ("scrub", 1))
cmd = scrub["steps"][0]["command"]
check("the one-shot defaults to a dry run", {"APPLY": "no"} in scrub.get("params", []), scrub.get("params"))
check("dry run by default, rewrites only with APPLY=yes, failures still fail", dry_ok(cmd))
check("mutant is caught: the one-shot always rewrites", not dry_ok(cmd.replace("MODE=check", "MODE=scrub")))

# the writers: no source of this repo puts a token into a clone or remote URL
TOKEN_URL = re.compile(r"(https?://)[^/\s\"'`]*\$\{?[A-Za-z_]*(TOKEN|PAT|PASSWORD)[A-Za-z_]*[^/\s\"'`]*@")
srcs = [p for pat in ("*/src/**/*", "_dispatch/**/*", "_shared/**/*") for p in glob.glob(os.path.join(REPO, pat), recursive=True)
        if re.search(r"\.(sh|py|ts|mjs|js|nix|yaml|yml)$", p) and not re.search(r"node_modules|/dist/|z_archive|/test", p[len(REPO):]) and os.path.isfile(p)]
hits = [p[len(REPO) + 1:] for p in srcs if TOKEN_URL.search(open(p, errors="replace").read())]
check("no source builds a token URL (%d files scanned)" % len(srcs), len(srcs) > 100 and not hits, hits)
check("the source lint catches a token URL", bool(TOKEN_URL.search('url="https://x-access-token:${GH_TOKEN:-}@github.com/$1.git"')))
print("FAILED" if fails else "PASS"); sys.exit(1 if fails else 0)
