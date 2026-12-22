#!/usr/bin/env python3
"""#2199 dev_gha-status polls only current repo names and reports a repo that returns nothing.
  R  GH_REPOS holds none of the pre-#1244 names (cloud unix front vault tools) and every name is a cloudy-* repo
  E  a repo with no answer is an explicit ERROR line and fails the run (no silent skip)
Each check runs again against a planted mutation and must turn red.   Run: python3 src/dags/test_gha_status_repos.py"""
import os, re, sys
import yaml
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = open(os.path.join(HERE, "dev_gha-status.yaml")).read()
OLD = {"cloud", "unix", "front", "vault", "tools"}

def repos(src):
    env = {k: v for e in yaml.safe_load(src)["env"] for k, v in e.items()}
    return [r for r in env["GH_REPOS"].split(",") if r]

def check_r(src):
    rs = repos(src)
    return bool(rs) and not (set(rs) & OLD) and all(r.startswith("cloudy-") for r in rs)

def check_e(src):
    cmd = yaml.safe_load(src)["steps"][0]["command"]
    return 'echo "ERROR:' in cmd and "BAD=1" in cmd and '[ "$BAD" = 0 ]' in cmd

def check_t(src):
    env = {k: v for e in yaml.safe_load(src)["env"] for k, v in e.items()}
    cmd = yaml.safe_load(src)["steps"][0]["command"]
    compose = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "compose.nix")).read()
    # #2222 the token is the container GITHUB_TOKEN, passed through to the step; an env entry X: ${X} would hand it the literal text
    return ('"GITHUB_TOKEN"' in compose and "Bearer $(printenv GITHUB_TOKEN)" in cmd and not any("${" in str(v) for v in env.values())
            and "GHA_POLL_PAT" not in src.replace("GHA_POLL_PAT was never", ""))

fails = 0
for name, fn, mut in [
    ("R current repo names", check_r, lambda s: s.replace("cloudy-t-infra,cloudy-u-containers", "cloud,unix,cloudy-u-containers")),
    ("T the API token is the passed-through GITHUB_TOKEN, never a self referencing env entry", check_t, lambda s: s.replace("  - GH_ORG:", "  - GITHUB_TOKEN: ${GITHUB_TOKEN}\n  - GH_ORG:")),
    ("E a repo with no answer fails the run loudly", check_e, lambda s: s.replace('[ "$BAD" = 0 ]', "true")),
]:
    ok = fn(SRC); red = not fn(mut(SRC))
    print(("ok   " if ok and red else "FAIL ") + name + ("" if red else " (mutant not caught)"))
    fails += 0 if ok and red else 1
sys.exit(1 if fails else 0)
