#!/usr/bin/env python3
# Per-repo index status of this surface's octocode DB (#2502), read by the MCP tool cgc.octocode.status.
# argv: the repos the surface may expose (the caller filters them, surface.ts). Prints one JSON object.
# graph = rows of graphrag_nodes / graphrag_relationships, semantic = rows of code_blocks, *_at = the table's
# newest Lance version on disk. A repo with no project dir, or only empty tables
# (a search on an unindexed repo creates them), is reported indexed=false.
# The project dir is the one octocode itself opens for /repos/<repo>: its own key, never a path-overlap guess
# (every fleet repo carries the same mirrored files, so a guess reports another repo's counts as this one's).
import datetime, importlib.util, json, os, sys

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("octocode_export", os.path.join(here, "octocode-export.py"))
ex = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ex)

def table(sd, name):
    """(rows, last write as ISO UTC) of one Lance table, (None, None) when it is missing or unreadable."""
    path = os.path.join(sd, name + ".lance")
    if not os.path.isdir(path):
        return None, None
    try:
        rows = ex.lance.dataset(path).count_rows()
    except Exception as e:
        print(f"[index-status] {path}: {e}", file=sys.stderr)
        return None, None
    versions = os.path.join(path, "_versions")
    at = os.path.getmtime(versions if os.path.isdir(versions) else path)
    return rows, datetime.datetime.fromtimestamp(at, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def embedding_model():
    """The code embedding model octocode is configured with, or None when no config declares one."""
    try:
        import tomllib
        with open(os.path.join(ex.DBROOT, "config.toml"), "rb") as f:
            return (tomllib.load(f).get("embedding") or {}).get("code_model")
    except Exception:
        return None

git_url_key = ex.git_url_key

def project_dir(repo):
    """The storage dir octocode keys /repos/<repo> to, or None when nothing is indexed there."""
    if not os.path.isdir(f"{ex.REPOS_ROOT}/{repo}"):
        return None
    sd = os.path.join(ex.DBROOT, ex.project_key(repo), "storage")
    built = any(os.path.isdir(os.path.join(sd, t + ".lance")) for t in ("graphrag_nodes", "code_blocks"))
    return sd if built else None

def status(repo):
    try:
        commit = ex.subprocess.check_output(["git", "-C", f"{ex.REPOS_ROOT}/{repo}", "rev-parse", "HEAD"],
                                            stderr=ex.subprocess.DEVNULL).decode().strip()
    except Exception:
        commit = ""
    sd = project_dir(repo)
    nodes, graph_at = table(sd, "graphrag_nodes") if sd else (None, None)
    edges, _ = table(sd, "graphrag_relationships") if sd else (None, None)
    chunks, semantic_at = table(sd, "code_blocks") if sd else (None, None)
    return {"repo": repo, "indexed": bool(nodes or chunks), "nodes": nodes, "edges": edges, "graph_at": graph_at,
            "chunks": chunks, "semantic_at": semantic_at, "head": commit[:8] or None}

if __name__ == "__main__":
    print(json.dumps({"embedding_model": embedding_model(), "repos": [status(r) for r in sys.argv[1:]]}))
