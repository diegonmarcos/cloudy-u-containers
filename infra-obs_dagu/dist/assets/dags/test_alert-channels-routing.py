#!/usr/bin/env python3
"""#2119 Alerts channels GHA, Dagu and Repos Commits: the three topics are declared and every source posts to its channel.
  T  infra-obs_ntfy/build.json declares ci_gha (GHA), ci_dagu (Dagu), ci_repos-commits (Repos Commits); both topic scanners list them
  G  dev_gha-status posts to ci_gha (and nowhere else)
  D  the Dagu base config has a failure handler posting to ci_dagu over the mesh address
  C  the GitHub bridge (Python and Go) copies a push (tagged from-ci_repos-commits, published to alert_resolve) and keeps dev_commits (the sync DAGs trigger on it)
Each check is run again against a planted mutation of its source and must turn red.
Run: python3 src/dags/test_alert-channels-routing.py   (needs yaml)"""
import json, os, re, sys
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
P = {
    "ntfy": "infra-obs_ntfy/build.json",
    "scan_py": "infra-obs_ntfy/src/code/topic-scanner.py",
    "scan_go": "infra-obs_ntfy-go/src/code/scanner/scanner.go",
    "gha": "infra-obs_dagu/src/dags/dev_gha-status.yaml",
    "base": "infra-obs_dagu/src/templates/base.yaml.tpl",
    "bridge_py": "infra-obs_ntfy/src/code/github-rss-to-ntfy.py",
    "bridge_go": "infra-obs_ntfy-go/src/code/ghrss/ghrss.go",
    "triggers": "infra-obs_dagu/src/triggers.json",
}
WANT = {"ci_gha": "GHA", "ci_dagu": "Dagu", "ci_repos-commits": "Repos Commits"}


def load(src=None):
    return {k: (src or {}).get(k) if (src or {}).get(k) is not None else open(os.path.join(ROOT, v)).read() for k, v in P.items()}


def check(t):
    bad = []
    topics = {x["name"]: x for x in json.loads(t["ntfy"])["topics"]}
    for n, title in WANT.items():
        if topics.get(n, {}).get("title") != title: bad.append(f"T topic {n} is not declared with the title {title}")
        if f'"{n}"' not in t["scan_py"]: bad.append(f"T topic-scanner.py does not list {n}")
        if f'"{n}"' not in t["scan_go"]: bad.append(f"T scanner.go does not list {n}")
    if "TOPIC=ci_gha\n" not in t["gha"] or "$NTFY_URL/$TOPIC" not in t["gha"] or "/dev_gha-status" in t["gha"].split("curl")[-1]: bad.append("G dev_gha-status does not post to ci_gha")
    h = (yaml.safe_load(t["base"].replace("$NOREPLY_PASSWORD", "x")) or {}).get("handler_on", {}).get("failure", {}).get("command", "")
    if "10.0.0.6:8090/ci_dagu" not in h: bad.append("D the Dagu base config has no failure handler posting to ci_dagu")
    if "|| true" not in h: bad.append("D the failure handler can fail the run")
    if "TOPIC_REPOS_COMMITS = 'ci_repos-commits'" not in t["bridge_py"] or "send_ntfy(topic=TOPIC_INFO" not in t["bridge_py"] or "from-{TOPIC_REPOS_COMMITS}" not in t["bridge_py"]: bad.append("C the Python bridge does not copy a push to ci_repos-commits")
    if 'TopicReposCommits = "ci_repos-commits"' not in t["bridge_go"] or "n.Topic == TopicCommits" not in t["bridge_go"] or "Topic: TopicInfo" not in t["bridge_go"] or '"from-"+TopicReposCommits' not in t["bridge_go"]: bad.append("C the Go bridge does not copy a push to ci_repos-commits")
    if 'TOPIC_COMMITS = \'dev_commits\'' not in t["bridge_py"] or "dev_commits" not in json.loads(t["triggers"]): bad.append("C dev_commits is gone (the sync DAGs trigger on it)")
    return bad


bad = check(load())
for b in bad: print("FAIL " + b)
if not bad: print("ok   routing: 3 topics declared and listed, GHA/Dagu/Repos Commits sources post to them")
mut = [
    ("a topic is not declared", "ntfy", lambda s: s.replace('"name": "ci_dagu"', '"name": "ci_x"')),
    ("the python scanner drops a topic", "scan_py", lambda s: s.replace('"ci_gha"', '"x"')),
    ("the go scanner drops a topic", "scan_go", lambda s: s.replace('"ci_dagu"', '"x"')),
    ("the GHA DAG posts to the old topic", "gha", lambda s: s.replace("TOPIC=ci_gha\n", "TOPIC=dev_gha-status\n")),
    ("the Dagu failure handler is gone", "base", lambda s: s.replace("handler_on:", "x_handler:")),
    ("the Dagu failure handler can fail the run", "base", lambda s: s.replace("|| true", "")),
    ("the python bridge stops copying", "bridge_py", lambda s: s.replace("send_ntfy(topic=TOPIC_INFO", "pass  # (topic=TOPIC_INFO")),
    ("the go bridge stops copying", "bridge_go", lambda s: s.replace("n.Topic == TopicCommits", "false")),
]
base = load()
for name, key, f in mut:
    t = dict(base); out = f(base[key])
    assert out != base[key], "mutant did not apply: " + name
    t[key] = out
    if check(t): print("ok   red on mutant: " + name)
    else: print("FAIL HOLLOW: " + name); bad.append(name)
print("FAILED" if bad else "PASS")
sys.exit(1 if bad else 0)
