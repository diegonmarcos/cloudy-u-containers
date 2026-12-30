#!/usr/bin/env python3
"""#2483: the slim agent images stay slim and safe, and the no-repository guard judges correctly. Static checks of the
declarations, each with a mutant; the image size itself is checked by the ship (docker.size_budget_mb)."""
import json, pathlib, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
HERMES, OPENCLAW = ROOT / "user-ai_hermes-agent", ROOT / "user-ai_openclaw"


def problems(files):
    out = []
    for name in ("hermes", "openclaw"):
        build, docker = json.loads(files[f"{name}.build"]), files[f"{name}.Dockerfile"]
        if not build.get("docker", {}).get("size_budget_mb"):
            out.append(f"{name}: no docker.size_budget_mb")
        if " AS slim\n" not in docker or not docker.endswith("\n# @FLATTEN-FINAL-STAGE@\n"):
            out.append(f"{name}: the Dockerfile is not flattened, so what it removes still ships")
    for token in ("@AGENT_TOOLBELT_APT@", "@AGENT_TOOLBELT_EXTRA_RUN@"):
        if token not in files["hermes.Dockerfile"]:
            out.append(f"hermes: the Dockerfile lost {token}")
    compose = files["hermes.compose"]
    for mount in ('"hermes_data:/opt/data"', '"hermes_cache_toolchain:/opt/data/toolchain"',
                  '"hermes_cache_nixroot:/opt/data/nixroot"'):
        if mount not in compose:
            out.append(f"hermes: compose lost the mount {mount}")
    seed = files["hermes.seed"]
    if "-v hermes-agent-data:/src:ro" not in seed or any(w in seed for w in (" rm /", " rm -", " mv ", "-delete")):
        out.append("hermes: the cache seed must only copy, from a read-only source")
    if json.loads(files["hermes.build"]).get("compose", {}).get("pre_hook") != "assets/hermes-cache-seed.sh":
        out.append("hermes: the cache seed is not the pre_hook, the cache volumes would start empty")
    return out


files = {
    "hermes.build": (HERMES / "build.json").read_text(),
    "openclaw.build": (OPENCLAW / "build.json").read_text(),
    "hermes.Dockerfile": (HERMES / "src/Dockerfile").read_text(),
    "openclaw.Dockerfile": (OPENCLAW / "src/Dockerfile").read_text(),
    "hermes.compose": (HERMES / "src/compose.nix").read_text(),
    "hermes.seed": (HERMES / "src/assets/hermes-cache-seed.sh").read_text(),
}
failed = problems(files)
mutants = {
    "budget removed": ("openclaw.build", '"size_budget_mb"', '"x"'),
    "flatten marker removed": ("hermes.Dockerfile", "# @FLATTEN-FINAL-STAGE@", ""),
    "toolbelt dropped": ("hermes.Dockerfile", "@AGENT_TOOLBELT_APT@", "jq"),
    "state volume dropped": ("hermes.compose", '"hermes_data:/opt/data"', ""),
    "seed moves instead of copying": ("hermes.seed", "cp -a", " mv "),
    "seed source writable": ("hermes.seed", "/src:ro", "/src"),
    "seed not run": ("hermes.build", "\"pre_hook\"", "\"x\""),
}
for label, (key, old, new) in mutants.items():
    assert old in files[key], label
    if not problems({**files, key: files[key].replace(old, new)}):
        failed.append(f"mutant survived: {label}")
if subprocess.run([sys.executable, str(ROOT / "_shared/test/git-repo-guard.py"), "--self-test"]).returncode:
    failed.append("git-repo-guard self-test")
for f in failed:
    print("FAIL", f)
print("slim-images:", "NOT GREEN" if failed else f"green ({len(mutants)} mutants killed)")
sys.exit(1 if failed else 0)
