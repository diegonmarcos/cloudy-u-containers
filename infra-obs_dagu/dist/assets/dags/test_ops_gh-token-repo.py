#!/usr/bin/env python3
"""Guard (#2455): ops_gh-token-repo sets the secret where it must, lists targets on a dry run, alerts once when a repo stays
without it, and never puts the token in an argument, the output or a file. Runs the real step and script under stub gh and
docker with a fixture value; each rule is turned red by a mutant. Run: python3 src/dags/test_ops_gh-token-repo.py (needs yaml, jq)"""
import json, os, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = open(os.path.join(HERE, "lib", "gh-token-repo.sh")).read()
STEP = yaml.safe_load(open(os.path.join(HERE, "ops_gh-token-repo.yaml")))["steps"][0]["command"]
FIXTURE = "plain fake value for the test"
MANIFEST = {"secrets": [{"name": "GH_TOKEN_REPO", "runtime_env": "GITHUB_TOKEN", "owner": "o",
                         "repos_from": {"repo": "m", "path": "list"}, "workflow": {"repo": "m", "file": "p.yml"}}]}
GH = r'''#!/bin/sh
echo "gh $*" >> "$T/argv"
case "$*" in
  *contents/${VAULT_DIR_NAME:-Shared}/configs/delivery/github-token-consumers.json*) cat "$T/manifest" ;;
  *github-token-consumers.json*) exit 1 ;;
  *contents/list*) printf '# comment\nalpha\nbeta dir\n' ;;
  "secret set"*) r=${5#o/}; cat > "$T/stdin"; [ "$r" != "${REFUSE:-}" ] || exit 1; : > "$T/has.$r" ;;
  *actions/secrets/*) r=${3#repos/o/}; [ -f "$T/has.${r%%/*}" ] ;;
  *dispatches*) echo x >> "$T/dispatched" ;;
esac
'''
DOCKER = '#!/bin/sh\necho "docker $*" >> "$T/argv"\nexec sh -s\n'
CURL = '#!/bin/sh\necho "$*" >> "$T/posts"\n'


def run(script, step=STEP, has=(), previous=None, dry="", refuse="", vdir="Shared"):
    with tempfile.TemporaryDirectory() as t:
        os.makedirs(t + "/bin")
        os.makedirs(t + "/lib")
        for n, body in (("gh", GH), ("docker", DOCKER), ("curl", CURL)):
            open(f"{t}/bin/{n}", "w").write(body)
            os.chmod(f"{t}/bin/{n}", 0o755)
        open(t + "/lib/gh-token-repo.sh", "w").write(script)
        open(t + "/lib/alert-state.sh", "w").write(open(os.path.join(HERE, "lib", "alert-state.sh")).read())
        open(t + "/manifest", "w").write(json.dumps(MANIFEST))
        for r in has:
            open(t + "/has." + r, "w").close()
        if previous:
            os.makedirs(t + "/state")
            open(t + "/state/value.sha256", "w").write(previous + "\n")
        env = dict(os.environ, T=t, PATH=t + "/bin:" + os.environ["PATH"], NO_APK="1", GITHUB_TOKEN=FIXTURE, DRY=dry, REFUSE=refuse, VAULT_DIR_NAME=vdir,
                   LIB=t + "/lib", STATE=t + "/state", ALERT_STATE_DIR=t + "/alerts", JOB_IMAGE="img", NTFY_URL="http://n")
        p = subprocess.run(["sh", "-c", step], env=env, capture_output=True, text=True)
        read = lambda f: open(f"{t}/{f}").read() if os.path.exists(f"{t}/{f}") else ""
        files = "".join(open(os.path.join(d, f)).read() for d, _, fs in os.walk(t) for f in fs if f != "stdin")
        return dict(rc=p.returncode, out=p.stdout + p.stderr, argv=read("argv"), posts=read("posts"), stdin=read("stdin"),
                    sets=read("argv").count("gh secret set"), dispatched=read("dispatched").count("x"), files=files,
                    sha=read("state/value.sha256").strip())


def failures(script, step=STEP):
    bad = []
    first = run(script, step)
    if (first["rc"], first["sets"], first["dispatched"]) != (0, 2, 1): bad.append("first delivery")
    if first["stdin"] != FIXTURE: bad.append("value not on stdin")
    again = run(script, step, has=("alpha", "beta"), previous=first["sha"])
    if (again["rc"], again["sets"], again["dispatched"]) != (0, 0, 0): bad.append("unchanged value sets again")
    gap = run(script, step, has=("alpha",), previous=first["sha"])
    if (gap["rc"], gap["sets"], gap["dispatched"]) != (0, 1, 0): bad.append("missing repo not filled")
    new = run(script, step, has=("alpha", "beta"), previous="old")
    if (new["sets"], new["dispatched"]) != (2, 1): bad.append("changed value not re-delivered")
    red = run(script, step, refuse="beta")
    if red["rc"] == 0 or red["posts"].count("/ops_reports") != 1 or "MISSING beta" not in red["posts"] or red["sha"]:
        bad.append("a repo without the secret is not one ops_reports error")
    dry = run(script, step, dry="1")
    if (dry["rc"], dry["sets"], dry["dispatched"], dry["posts"]) != (0, 0, 0, "") or "target beta" not in dry["out"]:
        bad.append("dry run")
    for r in (first, red, dry):
        if any(FIXTURE in r[k] for k in ("argv", "out", "files", "posts")): bad.append("value in an argument, output or file")
    for vdir in ("Shared", "Secrets"):   # #2517 parity: the manifest is found under either vault dir
        r = run(script, step, dry="1", vdir=vdir)
        if r["rc"] != 0 or "target beta" not in r["out"]:
            bad.append(f"manifest not read from {vdir}/")
    return bad


got = failures(SCRIPT)
for f in got:
    print("FAIL: " + f)
MUTANTS = {
    "value as an argument": ("script", 'gh secret set "$name" --repo "$owner/$r" >/dev/null', 'gh secret set "$name" --repo "$owner/$r" --body "$GH_TOKEN" >/dev/null'),
    "value in the docker arguments": ("step", "-e GH_TOKEN ", '-e GH_TOKEN="$(printenv GITHUB_TOKEN)" '),
    "value printed": ("script", 'echo "set $r"', 'echo "set $r $GH_TOKEN"'),
    "dry run ignored": ("script", 'echo "target $r"; continue', 'echo "target $r"'),
    "old vault path only": ("script", '"Secrets/$m" 2>/dev/null)', '"Shared/$m" 2>/dev/null)'),
    "no alert": ("step", "alert_fire gh-token-repo ops_reports", "true"),
}
for name, (where, old, new) in MUTANTS.items():
    src = SCRIPT if where == "script" else STEP
    ok = old in src and bool(failures(src.replace(old, new), STEP) if where == "script" else failures(SCRIPT, src.replace(old, new)))
    print(("ok:   " if ok else "FAIL: ") + "mutant %s is red" % name)
    if not ok:
        got.append(name)
sys.exit(1 if got else 0)
