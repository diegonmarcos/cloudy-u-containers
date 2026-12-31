#!/usr/bin/env python3
# #2502: the KG export labels a graph with the repo the index itself names, never by path or commit overlap.
# Scratch repos and DB; `lance` is stood in for (rows come from a JSON file), so it runs without the image.
import hashlib, importlib.util, json, os, subprocess, sys, tempfile, types

here = os.path.dirname(os.path.abspath(__file__))
root = tempfile.mkdtemp()
os.environ["OCTOCODE_HOME"] = f"{root}/home"
os.environ["OCTOCODE_REPOS_ROOT"] = f"{root}/repos"
os.environ["KG_GRAPHS_DIR"] = f"{root}/graphs"

def dataset(p):
    rows = json.load(open(os.path.join(p, "rows.json")))
    return types.SimpleNamespace(to_table=lambda **_: types.SimpleNamespace(to_pylist=lambda: rows))
lance = types.ModuleType("lance")
lance.dataset = dataset
sys.modules["lance"] = lance
spec = importlib.util.spec_from_file_location("export", os.path.join(here, "octocode-export.py"))
ex = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ex)

# Every repo carries the same mirrored files.
MIRRORED = [f"mirrored{i}.md" for i in range(10)]

def repo(name):
    path = f"{root}/repos/{name}"
    subprocess.run(["git", "init", "-q", path], check=True)
    subprocess.run(["git", "-C", path, "remote", "add", "origin", f"git@github.com:org/{name}.git"], check=True)
    for f in MIRRORED:
        open(f"{path}/{f}", "w").write("shared\n")
    subprocess.run(["git", "-C", path, "add", "-A"], check=True)
    subprocess.run(["git", "-C", path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], check=True)

def project(key, marker, says=None):
    d = f"{ex.DBROOT}/{key}"
    for table, rows in (("graphrag_nodes", [{"path": p} for p in MIRRORED + [marker]]), ("graphrag_relationships", [])):
        os.makedirs(f"{d}/storage/{table}.lance")
        json.dump(rows, open(f"{d}/storage/{table}.lance/rows.json", "w"))
    if says:
        json.dump({"repo": says, "phase": "semantic"}, open(f"{d}/.cgc-status-semantic.json", "w"))

def key(name):
    return hashlib.sha256(f"github.com/org/{name}".encode()).hexdigest()[:16]

def exported(name):
    out = ex.export(name)
    if out is None:
        return None
    data = json.load(open(out))
    assert data["_meta"]["repo"] == name and all(n["properties"]["repo"] == name for n in data["nodes"])
    return data["nodes"][-1]["properties"]["path"]

fails = []
def check(name, ok, got):
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        fails.append(f"{name}: {got}")

for name in ("alpha", "beta", "gamma", "delta"):
    repo(name)
# alpha's index was built under another origin, so only its own repo field names it.
project("0000000000000001", "alpha.kt", says="alpha")
project(key("gamma"), "gamma.kt")            # built on the box: no status file, octocode's own key
project(key("delta"), "other.kt", says="other")

check("the repo field names the project", exported("alpha") == "alpha.kt", exported("alpha"))
check("a repo with no index gets no graph, however many paths overlap", exported("beta") is None, exported("beta"))
check("an index without a status file is found by octocode's own key", exported("gamma") == "gamma.kt", exported("gamma"))
check("a project that names another repo is not relabelled", exported("delta") is None, exported("delta"))
sys.exit(f"{len(fails)} failure(s): {fails}" if fails else 0)
