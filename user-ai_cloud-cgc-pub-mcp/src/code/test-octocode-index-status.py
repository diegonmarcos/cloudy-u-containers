#!/usr/bin/env python3
# #2502: the status listing reports the project octocode opens for a repo, never another repo's. Scratch repos and
# a scratch DB; `lance` is stood in for (row counts are read from a file), so it runs without the image.
import hashlib, importlib.util, os, subprocess, sys, tempfile, types

here = os.path.dirname(os.path.abspath(__file__))
root = tempfile.mkdtemp()
os.environ["OCTOCODE_HOME"] = f"{root}/home"
os.environ["OCTOCODE_REPOS_ROOT"] = f"{root}/repos"

lance = types.ModuleType("lance")
lance.dataset = lambda p: types.SimpleNamespace(count_rows=lambda: int(open(os.path.join(p, "rows")).read()))
sys.modules["lance"] = lance
spec = importlib.util.spec_from_file_location("status", os.path.join(here, "octocode-index-status.py"))
st = importlib.util.module_from_spec(spec)
spec.loader.exec_module(st)

def repo(name, url):
    path = f"{root}/repos/{name}"
    subprocess.run(["git", "init", "-q", path], check=True)
    subprocess.run(["git", "-C", path, "remote", "add", "origin", url], check=True)
    open(f"{path}/README.md", "w").write("shared by every repo\n")

# Built the way octocode 0.22 names it: sha256 of the lowercased host/org/repo.
key = hashlib.sha256(b"github.com/org/cg-indexed").hexdigest()[:16]
for table, rows in (("graphrag_nodes", 7), ("graphrag_relationships", 5), ("code_blocks", 11)):
    d = f"{st.ex.DBROOT}/{key}/storage/{table}.lance"
    os.makedirs(d)
    open(f"{d}/rows", "w").write(str(rows))
repo("CG-Indexed", "git@github.com:org/CG-Indexed.git")
repo("other", "git@github.com:org/other.git")

fails = []
def check(name, ok, got):
    print(("PASS " if ok else "FAIL ") + name)
    if not ok:
        fails.append(f"{name}: {got}")

a = st.status("CG-Indexed")
check("the repo's own project is reported", (a["indexed"], a["nodes"], a["edges"], a["chunks"]) == (True, 7, 5, 11), a)
b = st.status("other")
check("a repo with no project of its own is not indexed", (b["indexed"], b["nodes"], b["chunks"]) == (False, None, None), b)
empty = hashlib.sha256(b"github.com/org/empty").hexdigest()[:16]
os.makedirs(f"{st.ex.DBROOT}/{empty}/storage/code_blocks.lance")
open(f"{st.ex.DBROOT}/{empty}/storage/code_blocks.lance/rows", "w").write("0")
repo("empty", "git@github.com:org/empty.git")
c = st.status("empty")
check("empty tables are not an index", (c["indexed"], c["chunks"]) == (False, 0), c)
check("an absent checkout is not indexed", st.status("absent")["indexed"] is False, st.status("absent"))
for url in ("https://x-token@github.com/Org/R.git", "ssh://git@github.com/org/r", "git@github.com:org/r.git"):
    check(f"url key {url.split('://')[0]}", st.git_url_key(url) == "github.com/org/r", st.git_url_key(url))
sys.exit(f"{len(fails)} failure(s): {fails}" if fails else 0)
