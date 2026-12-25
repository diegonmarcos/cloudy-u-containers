#!/usr/bin/env python3
"""#2244: the repo secret scan's declared list (build-reports.json .repo_scan) resolves to real checkouts. Every entry
is /repos/<dir> with <dir> in the REPO_MAP ops_git-sync keeps on the volume security_data_scan mounts there, at least
MIN of them, and the scan image has the git it walks them with. Each rule is proven red by a mutant.
Run: python3 test-repo-scan-list.py   (from infra-obs_reports/src; reads 1_cloud-configs/dist beside the repo)"""
import json, os, pathlib, re, sys

MIN = 5
SVC = pathlib.Path(__file__).resolve().parents[1]
ROOT = SVC.parent
DIST = pathlib.Path(os.environ.get("CLOUD_DATA_DIR") or ROOT.parent / "1_cloud-configs/dist") / "build-reports.json"
SCAN = json.loads(DIST.read_text())["repo_scan"]["repos"]
SYNC = (ROOT / "infra-obs_dagu/src/dags/ops_git-sync.yaml").read_text()
DAG = (ROOT / "infra-obs_dagu/src/dags/security_data_scan.yaml").read_text()
IMAGE = (SVC / "src/Dockerfile").read_text()


def verdict(scan, sync=SYNC, dag=DAG, image=IMAGE):
    cloned = {e.split(":")[0] for e in re.search(r"^  - REPO_MAP: (.*)$", sync, re.M).group(1).split()}
    bad = []
    if "-v octocode_repos:/repos:ro" not in dag:
        bad.append("security_data_scan does not mount octocode_repos at /repos")
    present = [r for r in scan if r["path"].startswith("/repos/") and r["path"][len("/repos/"):] in cloned]
    bad += [f"{r['path']} is not a checkout on the scan's volume" for r in scan if r not in present]
    if len(present) < MIN:
        bad.append(f"only {len(present)} declared repos resolve, need {MIN}")
    runtime = image.split("FROM debian:bookworm-slim", 1)[-1]
    if not re.search(r"^ +[a-z0-9 -]*\bgit\b[a-z0-9 -]* \\$", runtime, re.M):
        bad.append("the runtime image installs no git")
    return bad


bad = verdict(SCAN)
if bad:
    sys.exit("FAIL: " + "; ".join(bad))
MUTANTS = {
    "a pre-rename path": verdict(SCAN + [{"path": "~/git/cloud-t-infra"}]),
    "an empty list": verdict([]),
    "the volume not mounted": verdict(SCAN, dag=DAG.replace("-v octocode_repos:/repos:ro", "")),
    "a repo no longer cloned": verdict(SCAN, sync=SYNC.replace(SCAN[0]["path"][len("/repos/"):] + ":", "gone:")),
    "no git in the image": verdict(SCAN, image=IMAGE.replace("rsync jq git", "rsync jq")),
}
for name, got in MUTANTS.items():
    if not got:
        sys.exit(f"FAIL: mutant survived: {name}")
print(f"ok   repo scan list: {len(SCAN)} checkouts resolve, image has git; {len(MUTANTS)} mutants red")
