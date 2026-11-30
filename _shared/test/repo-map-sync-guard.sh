#!/bin/sh
# #1989: oci-apps ships failed (cloud-cgc-pub-mcp compose: "cannot access path .../octocode_repos/_data/<repo>")
# because the ops_git-sync DAG REPO_MAP, the only writer of the octocode_repos volume, was a stale copy of
# cloud-cgc-pub-mcp build.json .runtime.octocode.repo_map after the repo renames; the per-repo subpath mounts of
# the public MCP then pointed at directories nothing ever cloned. Guard: both DAG copies (src, dist/assets) carry
# exactly the build.json repo_map, and every subpath mount of the rendered compose is a dir the map clones.
# Usage: sh _shared/test/repo-map-sync-guard.sh [repo-root]
set -eu
ROOT="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
python3 - "$ROOT" <<'PY'
import sys, os, json, re
import yaml
root = sys.argv[1]
fail = 0
def ck(n, ok, d=""):
    global fail
    print(("  ok   " if ok else "  FAIL ") + n + ("" if ok else "  (" + d + ")"))
    if not ok: fail += 1
svc = os.path.join(root, "user-ai_cloud-cgc-pub-mcp")
bj = json.load(open(os.path.join(svc, "build.json")))
rmap = bj["runtime"]["octocode"]["repo_map"]
want = [f"{k}:{v}" for k, v in rmap.items()]
ck("repo_map is non-empty", len(want) >= 10, str(len(want)))
for rel in ("infra-obs_dagu/src/dags/ops_git-sync.yaml", "infra-obs_dagu/dist/assets/dags/ops_git-sync.yaml"):
    t = open(os.path.join(root, rel)).read()
    m = re.search(r"^[ \t]*-[ \t]*REPO_MAP:[ \t]*(.*)$", t, re.M)
    got = m.group(1).split() if m else None
    ck(f"{rel}: REPO_MAP present", got is not None)
    if got is not None:
        ck(f"{rel}: REPO_MAP == build.json repo_map", got == want,
           f"missing {sorted(set(want)-set(got))} extra {sorted(set(got)-set(want))}")
comp = os.path.join(svc, "dist", "compose", "docker-compose.yml")
y = yaml.safe_load(open(comp)) or {}
vol = bj["runtime"]["octocode"].get("repos_volume", "octocode_repos")
subs = set()
for s in (y.get("services") or {}).values():
    for v in s.get("volumes") or []:
        if isinstance(v, dict) and v.get("source") == vol and (v.get("volume") or {}).get("subpath"):
            subs.add(v["volume"]["subpath"])
ck("rendered compose has subpath mounts", len(subs) >= 5, str(len(subs)))
ck("every subpath mount is cloned by REPO_MAP", subs <= set(rmap), f"uncloned {sorted(subs-set(rmap))}")
sys.exit(1 if fail else 0)
PY
