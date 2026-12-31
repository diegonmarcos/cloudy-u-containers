#!/usr/bin/env python3
# ──────────────────────────────────────────────────────────────────────────
#  octocode-export.py — mirror octocode's GraphRAG into a kg-store ingest delta
# ──────────────────────────────────────────────────────────────────────────
#  octocode has no JSON dump, so we read its Lance tables directly:
#    <db>/<project-hash>/storage/graphrag_nodes.lance         (file nodes)
#    <db>/<project-hash>/storage/graphrag_relationships.lance (edges)
#    <db>/<project-hash>/storage/graphrag_git_metadata.lance  (commit_hash)
#
#  Repo→project dir: the index names its own repo. The producer writes
#  <project>/.cgc-status-<phase>.json {"repo": ...} into every per-repo index and
#  it travels with the DB. An index built on the box has no such file; its dir is
#  then the one octocode keys /repos/<repo> to (sha256 of the normalized origin).
#  Nothing is ever matched by file paths or commits: the fleet repos share
#  mirrored files, so a guess labels another repo's graph as this one's.
#
#  Emits the EXACT kg-ingest delta shape ({nodes:[{table,id,key,properties}],
#  edges:[{table,from,to,properties}]}) consumed by kg-ingest.mjs → SurrealDB.
#  Full file-level mirror: every file node (imports/exports/symbols/functions as
#  properties; the large embedding vector is dropped — kg-store embedder is off)
#  and every relationship. Node key = "<repo>:<path>"; edge from/to reference it.
#
#  Lance column schema (verified live):
#    nodes: id,name,kind,path,description,symbols,imports,exports,functions,
#           size_lines,language,hash,embedding
#    rels : id,source,target,relation_type,description,confidence,weight
# ──────────────────────────────────────────────────────────────────────────
import glob, hashlib, os, sys, re, json, subprocess
import lance

DBROOT     = (os.environ.get("OCTOCODE_HOME", "/home/appuser")).rstrip("/") + "/.local/share/octocode"
REPOS_ROOT = os.environ.get("OCTOCODE_REPOS_ROOT", "/repos")
OUT_DIR    = os.environ.get("KG_GRAPHS_DIR", "/app/graphs")

def jarr(v):
    """octocode stores symbols/imports/exports/functions as JSON-string columns."""
    if not v:
        return []
    try:
        out = json.loads(v)
        return out if isinstance(out, list) else []
    except Exception:
        return []

def ident(s):
    """SurrealDB edge-table name must be a bare identifier (kg-ingest does ->T-> unquoted)."""
    return re.sub(r"[^a-zA-Z0-9_]", "_", str(s or "related")) or "related"

def git_url_key(url):
    """octolib normalize_git_url (octocode 0.22): host/org/repo, lowercased, no scheme, userinfo or .git."""
    url = url.strip().removesuffix(".git")
    if "://" in url:
        url = re.sub(r"^[^/]*@", "", url.split("://", 1)[1])
    else:
        url = re.sub(r"^[^@]*@([^:]*):", r"\1/", url)
    return url.lower()

def project_key(repo):
    """The project id octocode gives /repos/<repo> (octolib path_to_id)."""
    path = f"{REPOS_ROOT}/{repo}"
    try:
        source = git_url_key(subprocess.check_output(["git", "-C", path, "remote", "get-url", "origin"],
                                                     stderr=subprocess.DEVNULL).decode())
    except Exception:
        source = ""
    return hashlib.sha256((source or os.path.realpath(path)).encode()).hexdigest()[:16]

def index_repo(project):
    """The repo the index itself says it holds (.cgc-status-<phase>.json "repo"), or None when it says nothing."""
    names = set()
    for f in glob.glob(os.path.join(glob.escape(project), ".cgc-status-*.json")):
        try:
            with open(f) as fh:
                name = json.load(fh).get("repo")
        except Exception as e:
            print(f"[export] {f}: unreadable ({e})", file=sys.stderr)
            continue
        if name:
            names.add(name)
    return names.pop() if len(names) == 1 else None

def find_project_dir(repo):
    """storage/ of the graph the index labels as `repo`, or None."""
    if not os.path.isdir(DBROOT):
        return None
    keyed = os.path.join(DBROOT, project_key(repo))
    named = [os.path.join(DBROOT, d) for d in sorted(os.listdir(DBROOT))]
    named = [p for p in named if index_repo(p) == repo]
    if keyed in named:
        named = [keyed]
    elif not named and index_repo(keyed) is None:
        named = [keyed]
    if len(named) != 1:
        print(f"[export] {repo}: {len(named)} project dirs could be it — skip", file=sys.stderr)
        return None
    sd = os.path.join(named[0], "storage")
    if not os.path.isdir(os.path.join(sd, "graphrag_nodes.lance")):
        print(f"[export] {repo}: no graphrag_nodes in {sd} — if the repo is indexed, graphrag persisted "
              f"nothing: force reindex it", file=sys.stderr)
        return None
    return sd

def export(repo):
    try:
        commit = subprocess.check_output(
            ["git", "-C", f"{REPOS_ROOT}/{repo}", "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL).decode().strip()
    except Exception as e:
        print(f"[export] {repo}: git rev-parse failed ({e})", file=sys.stderr)
        return None
    sd = find_project_dir(repo)
    if not sd:
        print(f"[export] {repo}: NO graph in the index — skip", file=sys.stderr)
        return None

    nrows = lance.dataset(sd + "/graphrag_nodes.lance").to_table().to_pylist()
    rrows = lance.dataset(sd + "/graphrag_relationships.lance").to_table().to_pylist()

    nodes = []
    for n in nrows:
        path = n.get("path") or n.get("id")
        if not path:
            continue
        key = f"{repo}:{path}"
        nodes.append({
            "table": "file", "id": key, "key": key, "layer": "code",
            "properties": {
                "repo": repo, "path": path, "node_type": n.get("kind"),
                "name": n.get("name"), "language": n.get("language"),
                "size_lines": int(n.get("size_lines") or 0),
                "description": n.get("description"),
                "symbols": jarr(n.get("symbols")), "imports": jarr(n.get("imports")),
                "exports": jarr(n.get("exports")), "functions": jarr(n.get("functions")),
                "hash": n.get("hash"),
            },
        })

    edges = []
    for r in rrows:
        src, tgt = r.get("source"), r.get("target")
        if not src or not tgt:
            continue
        edges.append({
            "table": ident(r.get("relation_type")),
            "from": f"{repo}:{src}", "to": f"{repo}:{tgt}",
            "properties": {
                "description": r.get("description"),
                "confidence": float(r.get("confidence") or 0),
                "weight": float(r.get("weight") or 0),
            },
        })

    os.makedirs(OUT_DIR, exist_ok=True)
    out = f"{OUT_DIR}/octocode-{repo}.json"
    with open(out, "w") as f:
        json.dump({"_meta": {"repo": repo, "layer": "code", "source": "octocode-lance",
                             "commit": commit}, "nodes": nodes, "edges": edges}, f)
    print(f"[export] {repo}: {len(nodes)} nodes + {len(edges)} edges → {out}", file=sys.stderr)
    return out

if __name__ == "__main__":
    # 2026-08-21: no hardcoded repo-name default (was "cloud" — the PRE-RENAME
    # dirname; a stale default here would silently export nothing, same class
    # of bug as the REPOS map fix in shared/libs/paths.ts / octocode.ts). This
    # is always invoked by reindex.sh with an explicit repo argv, so the env
    # fallback is only for manual/ad-hoc runs — fail loudly instead of
    # guessing a repo name that may no longer exist.
    repos = sys.argv[1:] or os.environ.get("OCTOCODE_REPOS", "").split()
    if not repos:
        print("[export] no repos given (pass as argv or set OCTOCODE_REPOS) — nothing to export", file=sys.stderr)
        sys.exit(1)
    rc = 0
    for repo in repos:
        if export(repo) is None:
            rc = 1
    sys.exit(rc)
