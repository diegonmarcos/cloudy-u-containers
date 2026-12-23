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

res="$t/r2"; chunk "$res/0" svc-a svc-b; chunk "$res/1" svc-c; rm "$res/1/ok"
bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null 2>&1 && { echo "FAIL a failed chunk was collected"; fail=1; } || echo "PASS a failed chunk (no ok marker) refuses the run"
check "a failed chunk -> nothing is staged, not even the green chunks" "$(staged)" ""
clean

res="$t/r3"; chunk "$res/0" svc-a svc-b
bash "$collect" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null 2>&1 && { echo "FAIL a missing chunk was collected"; fail=1; } || echo "PASS a chunk that never reported refuses the run"
check "a missing chunk -> nothing is staged" "$(staged)" ""
clean

res="$t/r4"; chunk "$res/0" svc-a svc-b; chunk "$res/1" svc-c
bash "$collect" "$r" "$res" 2 svc-a svc-b >/dev/null 2>&1 && { echo "FAIL a foreign service was collected"; fail=1; } || echo "PASS a chunk with a service the run was not given refuses the run"
clean
res="$t/r5"; chunk "$res/0" svc-a
bash "$collect" "$r" "$res" 1 svc-a svc-c >/dev/null 2>&1 && { echo "FAIL an uncovered service was accepted"; fail=1; } || echo "PASS a service no chunk rendered refuses the run"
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

# mutant: a collect whose refusals do not stop it (no gate) commits the green chunks of a red run
mut=$(mktemp); sed -e 's/^set -euo pipefail$/set -uo pipefail/' -e 's/ exit 1; }$/ }/' "$collect" > "$mut"
grep -q 'nothing is committed" >&2; exit 1; }' "$mut" && { echo "FAIL the gate mutant is not a mutant"; fail=1; }
res="$t/r8"; chunk "$res/0" svc-a svc-b; chunk "$res/1" svc-c; rm "$res/1/ok"
bash "$mut" "$r" "$res" 2 svc-a svc-b svc-c >/dev/null 2>&1 || true
[ -n "$(staged)" ] && echo "PASS the mutant without the gate is caught (it stages a red run)" || { echo "FAIL the mutant went unnoticed"; fail=1; }
rm -f "$mut"; clean

# ── render-dist.yml wiring ──
# (the job text goes through a file: `awk | grep -q` dies of SIGPIPE under pipefail once grep has its match)
jobhas() { job "$1" > "$t/job.txt"; grep -q${3:-} -- "$2" "$t/job.txt"; }
job() { awk -v j="$1" '/^jobs:/{in_jobs=1; next} in_jobs && /^  [a-z][a-z0-9_-]*:/{cur=$1; sub(":","",cur)} in_jobs && cur==j' "$wf"; }
check "the workflow has the plan, render, commit and courier jobs" \
  "$(awk '/^jobs:/{f=1;next} f && /^  [a-z][a-z0-9_-]*:/{sub(":","",$1); printf "%s ", $1}' "$wf" | sed 's/ $//')" "plan render commit courier"
jobhas render 'fail-fast: false' && echo "PASS render is a matrix that does not cancel its sibling chunks" || { echo "FAIL render fail-fast"; fail=1; }
jobhas render 'chunk: ${{ fromJSON(needs.plan.outputs.chunks) }}' && echo "PASS the render matrix is the plan's chunks" || { echo "FAIL render matrix"; fail=1; }
jobhas render 'ref: ${{ needs.plan.outputs.src_full }}' && echo "PASS every chunk renders the same source commit" || { echo "FAIL chunk ref"; fail=1; }
jobhas commit "if: needs.render.result == 'success'" && echo "PASS the commit job runs only when every chunk succeeded" || { echo "FAIL commit condition"; fail=1; }
jobhas commit 'render-dist-collect.sh' && echo "PASS the commit job stages through render-dist-collect.sh" || { echo "FAIL collect not wired"; fail=1; }
for j in plan render courier; do
  jobhas "$j" 'git (push|commit)|git/refs' E && { echo "FAIL the $j job writes to the repository"; fail=1; } || echo "PASS the $j job never commits, pushes or records refs"
done
jobhas courier "needs.render.result == 'success' && needs.commit.result == 'success'" && echo "PASS the courier reports a red chunk as a failed render" || { echo "FAIL courier JOB_OK"; fail=1; }
jobhas plan 'repository: diegonmarcos/cloudy-t-infra' && echo "PASS plan checks out 1_cicd, so the build.sh symlink check resolves (51271031156)" || { echo "FAIL plan lacks the 1_cicd checkout"; fail=1; }
jobhas render 'timeout-minutes: 45' && echo "PASS each chunk keeps the 45-minute cap" || { echo "FAIL chunk timeout"; fail=1; }

[ "$fail" = 0 ] && echo "render-dist batch: all cases pass" || { echo "render-dist batch: FAILED"; exit 1; }
