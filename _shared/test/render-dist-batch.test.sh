#!/usr/bin/env bash
# Tester for render-dist's batching (#2217): _shared/render-dist-chunks.sh splits a fan-out into matrix chunks,
# _shared/render-dist-collect.sh stages every chunk's dist/ or nothing, and render-dist.yml commits only from the
# commit job, only when every chunk job succeeded. Run by render-dist's plan job and by the courier.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
chunks="$here/render-dist-chunks.sh"; collect="$here/render-dist-collect.sh"; wf="$here/../.github/workflows/render-dist.yml"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }

# ── chunks ──
check "one service is one chunk" "$(bash "$chunks" 15 svc-a)" '["svc-a"]'
check "chunks keep the order and the size" "$(bash "$chunks" 2 a b c d e)" '["a b","c d","e"]'
check "a service named twice renders once" "$(bash "$chunks" 2 a b a c)" '["a b","c"]'
big=$(for i in $(seq 1 114); do printf 'svc-%03d ' "$i"; done)
# shellcheck disable=SC2086
out=$(bash "$chunks" 15 $big)
check "a 114-service fan-out is 8 chunks" "$(printf '%s' "$out" | jq length)" 8
check "every service of the fan-out is in exactly one chunk" "$(printf '%s' "$out" | jq -r '.[]' | tr ' ' '\n' | sort | uniq | wc -l | tr -d ' ')" 114
check "no chunk is larger than the size" "$(printf '%s' "$out" | jq '[.[] | split(" ") | length] | max')" 15
bash "$chunks" 0 a >/dev/null 2>&1 && { echo "FAIL size 0 accepted"; fail=1; } || echo "PASS size 0 is refused"
bash "$chunks" 3 >/dev/null 2>&1 && { echo "FAIL no services accepted"; fail=1; } || echo "PASS no services is refused"

# ── collect ──
r="$t/repo"; g() { git -C "$r" -c user.name=t -c user.email=t@t "$@"; }
mkdir -p "$r"; g init -q -b main
for s in svc-a svc-b svc-c; do mkdir -p "$r/$s/src" "$r/$s/dist"; echo 1 > "$r/$s/src/c"; echo 1 > "$r/$s/dist/c"; done
g add -A; g commit -qm base
# a chunk job: render (edit dist), stage only its dist, write the patch, then the ok marker
chunk() { # dir services... ; edits each service's dist (svc-b also gains a binary file)
  local d=$1; shift; mkdir -p "$d"
  for s in "$@"; do echo 2 > "$r/$s/dist/c"; [ "$s" = svc-b ] && printf '\x00\x01\x02' > "$r/$s/dist/bin"; g add -A -- "$s/dist"; done
  g diff --cached --binary --no-renames > "$d/dist.patch"; printf '%s' "$*" > "$d/ok"
  g reset -q --hard
}
fresh() { local d=$1; shift; mkdir -p "$d"; : > "$d/dist.patch"; printf '%s' "$*" > "$d/ok"; }
staged() { g diff --cached --name-only | sort | tr '\n' ' ' | sed 's/ $//'; }
clean() { g reset -q --hard; }

res="$t/r1"; chunk "$res/0" svc-a svc-b; chunk "$res/1" svc-c
bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null && echo "PASS every chunk green -> collect succeeds" || { echo "FAIL all green refused"; fail=1; }
check "every chunk green -> the union of the dists is staged" "$(staged)" "svc-a/dist/c svc-b/dist/bin svc-b/dist/c svc-c/dist/c"
check "nothing outside dist is staged" "$(g diff --cached --name-only | grep -cv '/dist/' || true)" 0
clean

# #2412: a chunk that never reported fails only its own services; the green chunk is still staged and the rest named.
res="$t/r2"; chunk "$res/0" svc-a svc-b; mkdir -p "$res/1"
FAILED_OUT="$t/f2" bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null 2>&1 && echo "PASS an unfinished chunk does not refuse the others" || { echo "FAIL unfinished chunk refused the run"; fail=1; }
check "an unfinished chunk -> only the green chunk is staged" "$(staged)" "svc-a/dist/c svc-b/dist/bin svc-b/dist/c"
check "an unfinished chunk -> its service is listed" "$(cut -f1 "$t/f2" | tr '\n' ' ')" "svc-c "
clean

res="$t/r3"; chunk "$res/0" svc-a svc-b
FAILED_OUT="$t/f3" bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null 2>&1 || { echo "FAIL a missing chunk refused the run"; fail=1; }
check "a missing chunk -> its service is listed" "$(cut -f1 "$t/f3" | tr '\n' ' ')" "svc-c "
clean

res="$t/r4"; chunk "$res/0" svc-a svc-b; chunk "$res/1" svc-c
bash "$collect" "$r" "$res" 2 svc-a svc-b >/dev/null 2>&1 && { echo "FAIL a foreign service was collected"; fail=1; } || echo "PASS a chunk with a service the run was not given refuses the run"
clean
res="$t/r5"; chunk "$res/0" svc-a
FAILED_OUT="$t/f5" bash "$collect" "$r" "$res" 1 svc-a svc-c >/dev/null 2>&1 || { echo "FAIL an uncovered service refused the run"; fail=1; }
check "a service no chunk rendered is listed as failed" "$(cut -f1 "$t/f5")" "svc-c"
clean

res="$t/r6"; mkdir -p "$res/0"; echo 9 > "$r/svc-a/src/c"; echo 2 > "$r/svc-a/dist/c"; g add -A
g diff --cached --binary --no-renames > "$res/0/dist.patch"; printf 'svc-a' > "$res/0/ok"; clean
bash "$collect" "$r" "$res" 1 svc-a >/dev/null 2>&1 && { echo "FAIL a patch outside dist was collected"; fail=1; } || echo "PASS a patch touching <svc>/src refuses the run"
check "a stray path -> nothing is staged" "$(staged)" ""
clean

res="$t/r7"; fresh "$res/0" svc-a svc-b; fresh "$res/1" svc-c
bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null && echo "PASS every dist already fresh -> collect succeeds" || { echo "FAIL fresh refused"; fail=1; }
check "every dist already fresh -> nothing staged" "$(staged)" ""
clean

# mutant: a collect whose refusals do not stop it stages a patch that reaches outside dist
mut="$t/collect-mutant.sh"; sed -e 's/^set -euo pipefail$/set -uo pipefail/' -e 's/ exit 1; }$/ }/' "$collect" > "$mut"
grep -q 'nothing is committed" >&2; exit 1; }' "$mut" && { echo "FAIL the gate mutant is not a mutant"; fail=1; }
bash "$mut" "$r" "$t/r6" 1 svc-a >/dev/null 2>&1 || true
[ -n "$(staged)" ] && echo "PASS the mutant without the gate is caught (it stages a stray path)" || { echo "FAIL the mutant went unnoticed"; fail=1; }
clean

# ── render-dist-chunk.sh: each service on its own (#2412) ──
one="$here/render-dist-chunk.sh"
fixture() { # repo dir: svc-good renders, svc-bad half-writes its dist then fails, svc-stray writes outside dist
  local d=$1 s; mkdir -p "$d"; git -C "$d" init -q -b main
  for s in svc-good svc-bad svc-stray; do mkdir -p "$d/$s/src" "$d/$s/dist"; echo 1 > "$d/$s/dist/c"; echo 1 > "$d/$s/src/c"; done
  echo 'echo 2 > dist/c' > "$d/svc-good/build.sh"
  echo 'set -e; echo half > dist/c; echo new > dist/partial; echo "error: secret mount missing"; false; true' > "$d/svc-bad/build.sh"
  echo 'set -e; echo 2 > dist/c; echo 2 > src/c' > "$d/svc-stray/build.sh"
  git -C "$d" add -A; git -C "$d" -c user.name=t -c user.email=t@t commit -qm base
}
# the chunk script reaches the secret-mount guard beside itself, so a mutant copy lives in a copy of the layout
mkdir -p "$t/shared/test"; cp "$here/test/render-dist-secret-mounts-guard.sh" "$t/shared/test/"; cp "$here/render-dist-reinject-secret-mounts.sh" "$t/shared/"
fixture "$t/c"; REINJECT="" COURIER_BEFORE="" bash "$one" "$t/c" "$t/out" svc-bad svc-good svc-stray >/dev/null && echo "PASS a failing service does not fail the chunk" || { echo "FAIL chunk exit"; fail=1; }
check "one service failing still renders the others" "$(cat "$t/out/ok")" "svc-good"
check "the failure list names each failed service and its step" "$(cut -f1,2 "$t/out/failed" | tr '\t\n' ': ')" "svc-bad:build svc-stray:stray "
grep -q 'secret mount missing' "$t/out/failed" && echo "PASS the failure list carries the error line" || { echo "FAIL no error line"; fail=1; }
check "a failed service leaves its dist untouched" "$(cat "$t/c/svc-bad/dist/c"; ls "$t/c/svc-bad/dist")" "$(printf '1\nc')"
check "the patch holds only the rendered service" "$(git -C "$t/c" apply --numstat "$t/out/dist.patch" | cut -f3)" "svc-good/dist/c"
# mutant: without the discard, the failed service's half-written dist survives
sed '/back to the index: nothing of this service stays/d' "$one" > "$t/shared/render-dist-chunk.sh"
fixture "$t/c2"; REINJECT="" COURIER_BEFORE="" bash "$t/shared/render-dist-chunk.sh" "$t/c2" "$t/out2" svc-bad svc-good >/dev/null 2>&1 || true
[ "$(cat "$t/c2/svc-bad/dist/c")" = 1 ] && { echo "FAIL the no-discard mutant went unnoticed"; fail=1; } || echo "PASS the no-discard mutant is caught"

# Two good services that each leave the engine's build.log: the first one's log is not the second one's stray path.
logs() { fixture "$1"; for s in svc-good svc-bad; do echo 'set -e; echo 2 > dist/c; echo log > build.log' > "$1/$s/build.sh"; done; git -C "$1" -c user.name=t -c user.email=t@t commit -qam logs; }
logs "$t/c3"; REINJECT="" COURIER_BEFORE="" bash "$one" "$t/c3" "$t/out3" svc-good svc-bad >/dev/null 2>&1 || true
check "two services leaving build.log both render" "$(cat "$t/out3/ok")" "svc-good svc-bad"
check "no failure is listed for them" "$(cat "$t/out3/failed")" ""
sed '/rm -f -- "${repo:?}\/${svc:?}\/build.log"/d' "$one" > "$t/shared/render-dist-chunk.sh"
cmp -s "$t/shared/render-dist-chunk.sh" "$one" && { echo "FAIL the build.log mutant is not a mutant"; fail=1; }
logs "$t/c4"; REINJECT="" COURIER_BEFORE="" bash "$t/shared/render-dist-chunk.sh" "$t/c4" "$t/out4" svc-good svc-bad >/dev/null 2>&1 || true
[ "$(cat "$t/out4/ok")" = "svc-good svc-bad" ] && { echo "FAIL the mutant that keeps build.log went unnoticed"; fail=1; } || echo "PASS the mutant that keeps build.log is caught"

# A manual dispatch of several services (no courier, no reinject flag): the public render drops the vault mounts of a
# committed compose; they are restored and the service renders (run 52616476319).
mounts() { fixture "$1"; mkdir -p "$1/svc-good/dist/compose"
  printf '# gen\n{"services":{"a":{"env_file":[".secrets"],"image":"x","volumes":["./.secrets.d:/run/secrets:ro"]}}}' > "$1/svc-good/dist/compose/docker-compose.yml"
  printf '%s\n' "printf '# gen\\n{\"services\":{\"a\":{\"image\":\"y\"}}}' > dist/compose/docker-compose.yml" > "$1/svc-good/build.sh"
  git -C "$1" add -A; git -C "$1" -c user.name=t -c user.email=t@t commit -qm mounts; }
mounts "$t/c5"; REINJECT=false COURIER_BEFORE="" bash "$one" "$t/c5" "$t/out5" svc-good >/dev/null 2>&1 || true
check "a manual run restores the committed secret mounts" "$(cat "$t/out5/ok")" "svc-good"
sed 's/^  steps="build reinject keep stray secrets"$/  steps="build keep stray secrets"/' "$one" > "$t/shared/render-dist-chunk.sh"
cmp -s "$t/shared/render-dist-chunk.sh" "$one" && { echo "FAIL the reinject mutant is not a mutant"; fail=1; }
mounts "$t/c6"; REINJECT=false COURIER_BEFORE="" bash "$t/shared/render-dist-chunk.sh" "$t/c6" "$t/out6" svc-good >/dev/null 2>&1 || true
check "the mutant without the reinject is refused by the guard" "$(cut -f1,2 "$t/out6/failed" | tr '\t' ':')" "svc-good:secrets"

# ── render-dist.yml wiring ──
# (the job text goes through a file: `awk | grep -q` dies of SIGPIPE under pipefail once grep has its match)
jobhas() { job "$1" > "$t/job.txt"; grep -q${3:-} -- "$2" "$t/job.txt"; }
job() { awk -v j="$1" '/^jobs:/{in_jobs=1; next} in_jobs && /^  [a-z][a-z0-9_-]*:/{cur=$1; sub(":","",cur)} in_jobs && cur==j' "$wf"; }
check "the workflow has the plan, render, commit, report and courier jobs" \
  "$(awk '/^jobs:/{f=1;next} f && /^  [a-z][a-z0-9_-]*:/{sub(":","",$1); printf "%s ", $1}' "$wf" | sed 's/ $//')" "plan render commit report courier"
jobhas render 'fail-fast: false' && echo "PASS render is a matrix that does not cancel its sibling chunks" || { echo "FAIL render fail-fast"; fail=1; }
jobhas render 'chunk: ${{ fromJSON(needs.plan.outputs.chunks) }}' && echo "PASS the render matrix is the plan's chunks" || { echo "FAIL render matrix"; fail=1; }
jobhas render 'ref: ${{ needs.plan.outputs.src_full }}' && echo "PASS every chunk renders the same source commit" || { echo "FAIL chunk ref"; fail=1; }
jobhas render 'render-dist-chunk.sh' && echo "PASS each chunk renders through render-dist-chunk.sh" || { echo "FAIL chunk script not wired"; fail=1; }
jobhas report 'exit 1' && echo "PASS the run goes red when a service did not render" || { echo "FAIL report job"; fail=1; }
jobhas commit "needs.plan.result == 'success'" && echo "PASS the commit job runs even when a service failed" || { echo "FAIL commit condition"; fail=1; }
jobhas commit 'render-dist-collect.sh' && echo "PASS the commit job stages through render-dist-collect.sh" || { echo "FAIL collect not wired"; fail=1; }
for j in plan render report courier; do
  jobhas "$j" 'git (push|commit)|git/refs' E && { echo "FAIL the $j job writes to the repository"; fail=1; } || echo "PASS the $j job never commits, pushes or records refs"
done
jobhas courier "needs.render.result == 'success' && needs.commit.result == 'success'" && echo "PASS the courier reports a failed commit job as a failed render" || { echo "FAIL courier JOB_OK"; fail=1; }
jobhas plan 'repository: diegonmarcos/cloudy-t-infra' && echo "PASS plan checks out 1_cicd, so the build.sh symlink check resolves (51271031156)" || { echo "FAIL plan lacks the 1_cicd checkout"; fail=1; }
jobhas render 'timeout-minutes: 45' && echo "PASS each chunk keeps the 45-minute cap" || { echo "FAIL chunk timeout"; fail=1; }

[ "$fail" = 0 ] && echo "render-dist batch: all cases pass" || { echo "render-dist batch: FAILED"; exit 1; }
