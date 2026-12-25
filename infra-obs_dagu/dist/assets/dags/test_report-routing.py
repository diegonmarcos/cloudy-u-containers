#!/usr/bin/env python3
"""#2348 reports never go to an alert topic: the ops success and prune reports and the deploy digest publish to alert_resolve, the
digest names the declared VMs (no unfilled placeholder), and the retired proof DAGs have no definition. Each rule is red by a mutant.
Run: python3 src/dags/test_report-routing.py   (needs yaml)"""
import os, re, subprocess, sys, tempfile
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
RETIRED = ["mail-2258-proof"]          # notify-policy alert_layout.report_routing.retired_dags (parity: test_alert_layout.sh)
fails = []


def check(name, ok, got=""):
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + repr(got)))
    ok or fails.append(name)


def steps(name):
    return {s["name"]: s["command"] for s in yaml.safe_load(open(os.path.join(HERE, name + ".yaml")))["steps"]}


def digest(script, restarts):
    """the real step with a stand-in ssh (every VM reports `restarts`) and curl -> the recorded curl arguments"""
    with tempfile.TemporaryDirectory() as d:
        for n, body in (("ssh", 'case "$*" in *"grep -c"*) echo %d ;; *) echo "    web (%dx)" ;; esac\n' % (restarts, restarts)),
                        ("curl", 'printf "%%s\\n" "$*" >> %s/posts\n' % d)):
            open(f"{d}/{n}", "w").write("#!/bin/sh\n" + body)
            os.chmod(f"{d}/{n}", 0o755)
        r = subprocess.run(["sh", "-e", "-c", script], env=dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", NTFY_URL="http://n"),
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        return open(f"{d}/posts").read()


def digest_ok(script):
    out = [digest(script, n) for n in (2, 0)]
    return all("http://n/alert_resolve" in p and "cicd_deploy-digest" not in p and "<user>" not in p and "<ip>" not in p
               and "ssh ubuntu@10.0.0.6 'docker ps" in p for p in out)


DIGEST = steps("ops_deploy-digest")["collect-deploys-and-notify"]
check("the deploy digest posts to alert_resolve with the declared VMs filled in", digest_ok(DIGEST), digest(DIGEST, 1))
for label, old, new in (("own topic again", "$NTFY_URL/alert_resolve", "$NTFY_URL/cicd_deploy-digest"),
                        ("placeholder back", "Action:\\n${ACTIONS}", "Action:\\n  ssh <user>@<ip>\\n")):
    assert old in DIGEST, label
    check("mutant caught: " + label, not digest_ok(DIGEST.replace(old, new)))


def report_topics(cmd, title):
    """the topics the curl carrying `title` posts to"""
    block = cmd[cmd.index('-H "Title: %s"' % title):]
    return re.findall(r'"\$NTFY_URL/([A-Za-z0-9_-]+)"', block)[:1]


for dag, title in (("ops_docker-prune", "Docker Prune"), ("ops_git-sync", "Git Sync")):
    cmd = next(c for c in steps(dag).values() if '-H "Title: %s"' % title in c)
    check("%s report goes to alert_resolve" % title, report_topics(cmd, title) == ["alert_resolve"], report_topics(cmd, title))
    check("mutant caught: %s to the ops topic" % title, report_topics(cmd.replace("$NTFY_URL/alert_resolve", "$NTFY_URL/ops"), title) != ["alert_resolve"])


def present(names):
    return sorted(n for n in RETIRED if n + ".yaml" in names)


check("no retired proof DAG is defined", present(os.listdir(HERE)) == [], present(os.listdir(HERE)))
check("mutant caught: a retired DAG file comes back", present(os.listdir(HERE) + ["mail-2258-proof.yaml"]) == ["mail-2258-proof"])
sys.exit(1 if fails else 0)
