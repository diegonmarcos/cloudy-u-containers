#!/usr/bin/env python3
"""git-partial-plan.py VOLUME DIR GITEA_BASE REPO_MAP PRIVATE_SKIP   (#2239 D2-alt, run on oci-apps as root)
git-partial-plan.py --new DIR NAME GITEA_BASE PRIVATE_SKIP          (ops_git-sync: may a NEW clone be blobless)

Decides, fail-closed, whether ONE clone may be converted and how. Prints shell assignments
(UID GID URL PROMISOR IDLE_MIN) on success, or "REFUSE <reason>" and exits 3.
  - octocode_repos: origin stays GitHub; promisor = remote "gitea" at GITEA_BASE/<REPO_MAP github name>.git
    (Fable amendment B). The private repos in PRIVATE_SKIP are refused until a gitea read credential
    is declared (C).
  - cloud-git-tree (agent clones): promisor = origin, which step (a) put on the current-name Gitea
    mirror; an origin outside GITEA_BASE is refused. Agent clones convert only when idle (IDLE_MIN).
  - history walkers: every repo in build-reports.json repo_scan with scan_history (security_data_scan
    walks git log -p) is refused, under its own name and every current name the registry
    (_git-repos-master 0_registry/repos.json renamed_from) maps it to, so a future repo_scan entry is
    excluded automatically. Unreadable or empty sources refuse everything (never "exclude nothing").
"""
import json, os, re, sys

VOLS = "/var/lib/docker/volumes"
SCAN_SRC = VOLS + "/octocode_repos/_data/cloudy-t-infra/1_cloud-configs/dist/build-reports.json"
REG_SRC = VOLS + "/octocode_repos/_data/_git-repos-master/0_registry/repos.json"


def refuse(why):
    print("REFUSE " + why)
    sys.exit(3)


def walk(x):
    if isinstance(x, dict):
        yield x
        for v in x.values():
            yield from walk(v)
    elif isinstance(x, list):
        for v in x:
            yield from walk(v)


def history_excludes(scan_src=SCAN_SRC, reg_src=REG_SRC):
    try:
        scan = json.load(open(scan_src))["repo_scan"]
        reg = json.load(open(reg_src))
    except Exception as e:  # fail closed
        refuse("history-walker sources unreadable (%s)" % e.__class__.__name__)
    names = {os.path.basename(r["path"].rstrip("/")) for r in scan.get("repos", []) if r.get("scan_history", True)}
    if not scan.get("repos"):
        refuse("repo_scan lists no repos: cannot derive the history-walker exclude list")
    current = set(names)
    for e in walk(reg):
        nm = e.get("name")
        if isinstance(nm, str) and set(e.get("renamed_from") or []) & names:
            current.add(nm)
    return current


def new_clone(argv):
    """--new DIR NAME GITEA_BASE PRIVATE_SKIP: may a NEW octocode clone be blobless? Prints URL=, else REFUSE (= full clone)."""
    d, name, base, private = argv
    if d in private.split() or name in private.split():
        refuse("%s is private: full clone until a gitea read credential is declared" % name)
    if {d, name} & history_excludes():
        refuse("%s is walked by security_data_scan (repo_scan scan_history): full clone" % name)
    print("URL=%s/%s.git" % (base.rstrip("/"), name))


def main(argv):
    vol, d, base, repo_map, private = argv[1:6]
    if vol not in ("octocode_repos", "cloud-git-tree"):
        refuse("volume %s is not a declared clone volume" % vol)
    if not re.fullmatch(r"[A-Za-z0-9._-]+", d) or d.startswith((".", "_")):
        refuse("bad dir %r" % d)
    path = "%s/%s/_data/%s" % (VOLS, vol, d)
    if not os.path.isdir(path + "/.git"):
        refuse("%s is not a clone" % path)
    excl = history_excludes()
    st = os.stat(path)
    base = base.rstrip("/")
    cfg = open(path + "/.git/config").read()
    m = re.search(r'\[remote "origin"\][^\[]*?url = (\S+)', cfg)
    origin = m.group(1) if m else ""
    if vol == "octocode_repos":
        pairs = dict(p.split(":", 1) for p in repo_map.split() if ":" in p)
        if d not in pairs:
            refuse("%s is not in REPO_MAP" % d)
        name = pairs[d]
        if d in private.split() or name in private.split():
            refuse("%s is private: skipped until a gitea read credential is declared for ops_git-sync" % name)
        if {d, name} & excl:
            refuse("%s is walked by security_data_scan (repo_scan scan_history)" % name)
        if not origin.endswith("/%s.git" % name):
            refuse("origin %s is not the REPO_MAP repo %s" % (origin, name))
        url, promisor, idle = "%s/%s.git" % (base, name), "gitea", ""
    else:
        if not origin.startswith(base + "/"):
            refuse("origin is not on the Gitea base (step (a) not applied): kept")
        name = origin[len(base) + 1:].removesuffix(".git")
        if name in private.split():
            refuse("%s is private: skipped" % name)
        if {d, name} & excl:
            refuse("%s is walked by security_data_scan (repo_scan scan_history)" % name)
        url, promisor, idle = origin, "origin", "60"
    print("UID=%d GID=%d URL=%s PROMISOR=%s IDLE_MIN=%s" % (st.st_uid, st.st_gid, url, promisor, idle))


if __name__ == "__main__":
    if len(sys.argv) == 6 and sys.argv[1] == "--new":
        new_clone(sys.argv[2:6])
        sys.exit(0)
    if len(sys.argv) != 6:
        refuse("usage: VOLUME DIR GITEA_BASE REPO_MAP PRIVATE_SKIP")
    main(sys.argv)
