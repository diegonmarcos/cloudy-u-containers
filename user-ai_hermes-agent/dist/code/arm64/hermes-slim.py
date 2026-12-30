# Build step of src/Dockerfile (#2483): remove what the running agent never reads, re-record the digests of the
# tool trees that changed (pm re-downloads a tool whose tree no longer matches), then check the agent still starts.
import glob, json, os, pathlib, shutil, subprocess, sys

ROOT = "/opt/hermes"
# uv-cache is only a seed for plugin installs: without it uv downloads what it needs.
REMOVE = [
    "uv-cache", "contributors", "evals", "tests-js",
    "apps/desktop/src", "apps/desktop/e2e", "apps/desktop/electron", "apps/desktop/docs",
    "apps/desktop/pr-assets", "apps/desktop/packaging",
    "tools/ffmpeg-*/bin/ffplay", "tools/ffmpeg-*/man", "tools/ffmpeg-*/doc",
    "tools/node-*/include", "tools/node-*/share", "tools/node-*/CHANGELOG.md",
    "/usr/share/doc", "/usr/share/man", "/usr/share/locale",
]
sys.path.insert(0, ROOT)
from pm.store import digest_matches, tree_digest

facts_path = f"{ROOT}/tools/facts.json"
with open(facts_path) as f:
    facts = json.load(f)
# only packages with an unpacked tree and a recorded digest can be checked; some facts carry neither
trees = {n: (pathlib.Path(ROOT, "tools", f["entry"]), f) for n, f in facts["packages"].items() if f.get("entry") and f.get("digest")}
intact = [n for n, (entry, fact) in trees.items() if digest_matches(entry, fact["digest"])]

for pattern in REMOVE:
    for p in glob.glob(os.path.join(ROOT, pattern)):
        print("remove", p)
        shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.remove(p)

for name in intact:
    entry, fact = trees[name]
    if name in ("ffmpeg", "node"):
        fact["digest"] = tree_digest(entry)
    assert digest_matches(entry, fact["digest"]), f"{name}: tool tree does not match its recorded digest"
print("tool trees matching their digest:", ", ".join(intact))
with open(facts_path, "w") as f:
    json.dump(facts, f, indent=2)

env = dict(os.environ, HERMES_HOME="/tmp/hermes-smoke")
def run(*cmd):
    print("check", *cmd, flush=True)
    subprocess.run(cmd, check=True, env=env, cwd=ROOT)

tool = lambda pattern: glob.glob(f"{ROOT}/tools/{pattern}")[0]
run(f"{ROOT}/libexec/hermes", "--version")
run(f"{ROOT}/.venv/bin/python", "-c", "import run_agent, gateway.run, model_tools")
run(tool("chromium-*/chrome-linux-arm64/chrome"), "--version")
run(tool("ffmpeg-*/bin/ffmpeg"), "-hide_banner", "-version")
run(tool("ffmpeg-*/bin/ffprobe"), "-hide_banner", "-version")
run(tool("node-*/bin/node"), "--version")
for leftover in ("hermes-smoke", "hermes-runtime", "node-compile-cache"):
    shutil.rmtree(f"/tmp/{leftover}", ignore_errors=True)
