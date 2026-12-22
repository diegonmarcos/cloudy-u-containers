#!/usr/bin/env python3
"""#2226: the channel check asks for every declared channel, under its slug or a legacy name, without a bot token.
Run: python3 src/dags/test_health_ntfy-mattermost-sync.py  (exit 0 = pass)"""
import json, os, stat, subprocess, sys, tempfile, yaml
HERE = os.path.dirname(os.path.abspath(__file__))
step = [s for s in yaml.safe_load(open(os.path.join(HERE, "health_ntfy-mattermost-sync.yaml")))["steps"] if s["name"] == "check-channels-exist"][0]["command"]
tmp = tempfile.mkdtemp()
policy = os.path.join(tmp, "build-notify.json")
json.dump({"alert_layout": {"channels": {"c3-new": {"legacy_names": ["c3_old"]}, "c3-other": {}, "c3-host-<peer>": {}, "all": {"kept": True}}}}, open(policy, "w"))
ssh = os.path.join(tmp, "ssh")
open(ssh, "w").write('#!/bin/sh\nprintf \'%s\\n\' $HAVE_CHANNELS\n')
os.chmod(ssh, os.stat(ssh).st_mode | stat.S_IEXEC)
fails = 0

def run(have):
    env = dict(os.environ, PATH=tmp + ":" + os.environ["PATH"], HAVE_CHANNELS=have, NOTIFY_JSON=policy, MM_TEAM="main")
    return subprocess.run(["bash", "-e", "-c", step], env=env, capture_output=True, text=True, timeout=60)

def check(name, ok, info=""):
    global fails
    print(("ok:   " if ok else "FAIL: ") + name + ("" if ok else "  " + info))
    fails += 0 if ok else 1

r = run("c3_old c3-other"); check("a legacy name counts", r.returncode == 0 and "2/2" in r.stdout, r.stdout + r.stderr)
r = run("c3-new c3-other"); check("the new slug counts", r.returncode == 0, r.stdout + r.stderr)
r = run("c3-new"); check("a missing declared channel fails and is named", r.returncode == 1 and "c3-other" in r.stdout, r.stdout)
r = run(""); check("an unreadable server fails", r.returncode == 1, r.stdout)
check("no bot token is read", "MM_BOT_TOKEN" not in step)
print("FAILED" if fails else "PASS")
sys.exit(1 if fails else 0)
