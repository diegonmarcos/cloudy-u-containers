#!/usr/bin/env bash
# #2201 caddy-dist-refresh.sh decide: stale only when the fleet Caddy declarations differ from the last refreshed ones; unreadable = loud failure.
set -uo pipefail
cd "$(dirname "$0")/../.."
S=_shared/caddy-dist-refresh.sh
pass=0; fail=0
ck() { if [ "$2" = "$3" ]; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 (want '$3', got '$2')"; fail=$((fail+1)); fi; }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT; mkdir -p "$W/_shared"
echo '{"routes":["a"]}' > "$W/a.json"; echo '{"edge":["x"]}' > "$W/b.json"
run() { CADDY_DECL_A="$W/a.json" CADDY_DECL_B="$W/b.json" bash "$S" decide "$W" 2>&1; }
o=$(run); ck "no marker yet: stale" "$(printf '%s' "$o" | grep -c '^stale=true')" 1
sha=$(printf '%s' "$o" | sed -n 's/^sha=//p'); ck "a 64-char sha is printed" "${#sha}" 64
echo "$sha" > "$W/_shared/caddy-declarations.sha"
o=$(run); ck "marker equals the declarations: fresh" "$(printf '%s' "$o" | grep -c '^stale=false')" 1
echo '{"routes":["a","kg-store"]}' > "$W/a.json"
o=$(run); ck "a route added upstream (the cloud-kg-store case): stale again" "$(printf '%s' "$o" | grep -c '^stale=true')" 1
echo '{"edge":["x","y"]}' > "$W/b.json"; echo '{"routes":["a"]}' > "$W/a.json"
o=$(run); ck "the edge declaration alone changing also makes it stale" "$(printf '%s' "$o" | grep -c '^stale=true')" 1
o=$(CADDY_DECL_A="$W/missing.json" CADDY_DECL_B="$W/b.json" bash "$S" decide "$W" 2>&1); rc=$?
ck "an unreadable declaration fails loudly (never reported fresh)" "$rc$(printf '%s' "$o" | grep -c 'cannot read')" "11"
: > "$W/a.json"; o=$(run); ck "an empty declaration is refused" "$(printf '%s' "$o" | grep -c 'empty declaration')" 1
# the workflow wires the script, the render, the marker commit and the skip-ci
wf=.github/workflows/caddy-dist-refresh.yml
ck "the workflow decides with the script" "$(grep -c 'caddy-dist-refresh.sh decide' $wf)" 1
ck "a dispatch can pin the declarations commit (raw main is cached)" "$(grep -c 'cloudy-t-infra/$DECL_REF/' $wf)$(grep -c 'declarations_ref:' $wf)" 11
ck "it renders both Caddyfile dists through render-dist without a Ship (courier=false)" "$([ "$(grep -c 'courier=false' $wf)" -ge 1 ] && [ "$(grep -c 'for svc in infra-sec_caddy infra-sec_caddy-public' $wf)" -ge 1 ] && echo yes || echo no)" yes
ck "one render-dist run per service (render-dist refuses several with reinject_secret_mounts: every run failed until this)" "$(grep -c 'exactly ONE service' $wf)$(grep -c -- '-f service="\$svc"' $wf)" 11
ck "the marker is written only after the render succeeded (a failed render exits before the commit step)" "$(grep -c 'the marker is NOT written' $wf)" 1
ck "the commit message carries [skip ci]" "$([ "$(grep -c '\[skip ci\]' $wf)" -ge 1 ] && echo yes || echo no)" yes
# run the render step itself against a stub gh: what does each render-dist outcome do to the run and to the marker?
python3 - "$wf" <<'PY'
import os, subprocess, sys, tempfile, yaml
SRC = open(sys.argv[1]).read()
def problems(src):
    steps = yaml.safe_load(src)["jobs"]["refresh"]["steps"]
    render = next(s for s in steps if s.get("name", "").startswith("Render both"))
    commit = next(s for s in steps if s.get("name") == "Commit the marker")
    cond = commit.get("if", "")
    bad = []
    with tempfile.TemporaryDirectory() as w:
        for name, body in (("gh", 'case "$*" in "workflow run"*) ;; *runs?event*) echo 1 ;; *) echo "$ST" ;; esac'), ("sleep", ":")):
            p = os.path.join(w, name); open(p, "w").write("#!/bin/sh\n" + body + "\n"); os.chmod(p, 0o755)
        for st, red, marker in (("completed success", False, True), ("completed cancelled", False, False),
                                ("completed failure", True, False), ("completed timed_out", True, False),
                                ("completed skipped", True, False), ("in_progress ", True, False)):
            out = os.path.join(w, "out"); open(out, "w").close()
            env = dict(os.environ, PATH=w + ":" + os.environ["PATH"], ST=st, GITHUB_REPOSITORY="o/r", GITHUB_OUTPUT=out)
            r = subprocess.run(["bash", "-c", render["run"]], env=env, capture_output=True, text=True)
            cancelled = "cancelled=true" in open(out).read()
            # the commit step runs only after a green render step, and unless its condition excludes a cancelled render
            wrote = r.returncode == 0 and not (cancelled and "steps.render.outputs.cancelled != 'true'" in cond and render.get("id") == "render")
            if (r.returncode != 0) != red or wrote != marker:
                bad.append(f"'{st}': red={r.returncode != 0} marker={wrote}, want red={red} marker={marker}")
            if st == "completed cancelled" and "::notice::" not in r.stdout:
                bad.append("a cancelled render posts no notice")
    return bad
if problems(SRC):
    sys.exit("  FAIL " + "; ".join(problems(SRC)))
print("  ok   success writes the marker; cancelled is green without it; every other outcome is red")
for name, old, new in (
    ("cancelled is red again", '"completed cancelled")', '"never")'),
    ("cancelled writes the marker", "&& steps.render.outputs.cancelled != 'true'", ""),
    ("failure is green", '"completed cancelled")', '"completed cancelled"|"completed failure")'),
    ("any outcome is green", '"completed cancelled")', '*)'),
):
    assert old in SRC, f"mutant '{name}' no longer applies"
    if not problems(SRC.replace(old, new, 1)):
        sys.exit(f"  FAIL mutant '{name}' passes")
    print(f"  ok   mutant is red: {name}")
PY
ck "render outcomes and their mutants" $? 0
echo "caddy-dist-refresh: $pass passed, $fail failed"; [ "$fail" -eq 0 ]
