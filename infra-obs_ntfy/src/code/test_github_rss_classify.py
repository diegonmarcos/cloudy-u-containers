#!/usr/bin/env python3
"""#2117 P4: GitHub Atom titles are routed to the right ntfy topic with the right label.
The feed of 2026-12 titles pushes "<user> pushed <repo>"; the old 'pushed to' test sent every one
to dev_releases as [OTHER]. Each case below is a real title shape; a mutation restoring the old
push test must turn C1 red. Run: python3 src/code/test_github_rss_classify.py"""
import importlib.util, os, sys
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("g", os.path.join(here, "github-rss-to-ntfy.py"))
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
cases = [
    ("diegonmarcos pushed cloudy-u-containers", "dev_commits", "push"),
    ("diegonmarcos pushed to main in diegonmarcos/cloudy-t-infra", "dev_commits", "push"),
    ("diegonmarcos created a branch fix in diegonmarcos/x", "dev_commits", "branch"),
    ("diegonmarcos deleted branch old at diegonmarcos/x", "dev_commits", "branch"),
    ("diegonmarcos opened a pull request in diegonmarcos/x", "dev_pull-requests", "pr"),
    ("diegonmarcos merged a pull request in diegonmarcos/x", "dev_pull-requests", "pr"),
    ("diegonmarcos released v1.2 of diegonmarcos/x", "dev_releases", "release"),
    ("diegonmarcos created a tag v1.2 in diegonmarcos/x", "dev_releases", "release"),
    ("diegonmarcos opened an issue in diegonmarcos/x", "dev_releases", "issue"),
    ("diegonmarcos starred someone/y", "dev_releases", "social"),
    ("diegonmarcos forked someone/y", "dev_releases", "social"),
    ("diegonmarcos created a repository diegonmarcos/new", "dev_releases", "repo"),
    ("diegonmarcos made diegonmarcos/x public", "dev_releases", "repo"),
]
fails = 0
for i, (title, topic, kind) in enumerate(cases, 1):
    got = g.classify_event(title)
    ok = got == (topic, kind)
    fails += 0 if ok else 1
    print(("ok   " if ok else "FAIL ") + "C%d %r -> %s" % (i, title, got))
src = open(os.path.join(here, "github-rss-to-ntfy.py")).read()
mut = src.replace("re.search(r'\\bpushed\\b', t) or 'committed' in t", "'pushed to' in t or 'committed' in t")
if mut == src:
    print("FAIL mutation anchor missing"); fails += 1
else:
    ns = {}
    exec(compile(mut.replace("sys.stdout.reconfigure(line_buffering=True)", "pass"), "mut", "exec"), ns)
    red = ns["classify_event"]("diegonmarcos pushed cloudy-u-containers") != ("dev_commits", "push")
    print(("ok   " if red else "FAIL ") + "M the old 'pushed to' test is caught")
    fails += 0 if red else 1
print("PASS" if not fails else "FAILED %d" % fails)
sys.exit(1 if fails else 0)
