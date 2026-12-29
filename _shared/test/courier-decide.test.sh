#!/usr/bin/env bash
# Tester for _shared/courier-decide.sh (run by dispatch-cloud-infra.yml before every decision).
# Builds a throwaway repo with one service and replays the flow that went red four times on 2026-11-18.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
decide="$here/courier-decide.sh"
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
g() { git -C "$t" -c user.name=t -c user.email=t@t "$@"; }
fail=0
check() { # name expected-action expected-services expected-after output
  local a s af
  a=$(printf '%s\n' "$5" | sed -n 's/^action=//p'); s=$(printf '%s\n' "$5" | sed -n 's/^services=//p')
  af=$(printf '%s\n' "$5" | sed -n 's/^after=//p')
  if [ "$a" = "$2" ] && [ "$s" = "$3" ] && [ "$af" = "$4" ]; then echo "PASS $1"
  else echo "FAIL $1: got action=$a services=$s after=$af, want action=$2 services=$3 after=$4"; fail=1; fi
}

g init -q -b main
mkdir -p "$t/svc-a/src" "$t/svc-a/dist" "$t/_shared"
echo '{}' > "$t/svc-a/build.json"; echo '#!/bin/sh' > "$t/svc-a/build.sh"
echo v1 > "$t/svc-a/src/app.conf"; echo v1 > "$t/svc-a/dist/app.conf"; echo x > "$t/_shared/lib.nix"
g add -A; g commit -qm base; base=$(g rev-parse HEAD)

# 1. src-only push -> no Ship dispatch; render-dist gets the service.
echo v2 > "$t/svc-a/src/app.conf"; g commit -qam "svc-a: src change"; src=$(g rev-parse HEAD)
check "src-only push -> render, no Ship" render svc-a "$src" "$(bash "$decide" push "$base" "$src" "$t")"

# 2. render-dist commits the dist and hands back by workflow_dispatch -> Ship at the render sha.
echo v2 > "$t/svc-a/dist/app.conf"; g commit -qam "ci(render-dist): re-render svc-a/dist [skip ci]"; rnd=$(g rev-parse HEAD)
out=$(bash "$decide" workflow_dispatch "$base" "$rnd" "$t")
check "render commit -> Ship at that sha" ship "" "$rnd" "$out"
printf '%s\n' "$out" | grep -qx "before=$base" && echo "PASS render hand-back keeps the push's before" || { echo "FAIL before not kept"; fail=1; }

# 3. dist-only push -> Ship, as before.
echo v3 > "$t/svc-a/dist/app.conf"; g commit -qam "svc-a: dist only"; dst=$(g rev-parse HEAD)
check "dist-only push -> Ship" ship "" "$dst" "$(bash "$decide" push "$rnd" "$dst" "$t")"

# Extra: build.json-only push (the maddy 97218a2 shape) is a render input too.
echo '{"x":1}' > "$t/svc-a/build.json"; g commit -qam "svc-a: build.json"; bj=$(g rev-parse HEAD)
check "build.json-only push -> render" render svc-a "$bj" "$(bash "$decide" push "$dst" "$bj" "$t")"
# Extra: non-service paths only -> Ship, as before.
echo y > "$t/_shared/lib.nix"; g commit -qam "shared"; sh=$(g rev-parse HEAD)
check "_shared-only push -> Ship" ship "" "$sh" "$(bash "$decide" push "$bj" "$sh" "$t")"
# Tooling-only push (a claude mirror regeneration) -> nothing dispatched; with a service file beside it, Ship as before.
mkdir -p "$t/.claude" "$t/_dotfiles"; echo 1 > "$t/.claude/run.sh"; echo 1 > "$t/_dotfiles/run.sh"; g add -A; g commit -qm mirrors; mir=$(g rev-parse HEAD)
check "tooling-only push -> skip" skip "" "$mir" "$(bash "$decide" push "$sh" "$mir" "$t")"
echo 2 > "$t/.claude/run.sh"; echo z > "$t/_shared/lib.nix"; g commit -qam "mirrors and shared"; mir2=$(g rev-parse HEAD)
check "tooling plus _shared -> Ship" ship "" "$mir2" "$(bash "$decide" push "$mir" "$mir2" "$t")"
g reset -q --hard "$sh"
# Extra: undiffable range (branch creation) -> Ship, the old behaviour.
check "zero before -> Ship" ship "" "$sh" "$(bash "$decide" push 0000000000000000000000000000000000000000 "$sh" "$t")"

# Extra (#1978): a Docker-only service (no dist/, no src/flake.nix) has nothing to render -> Ship from the push.
mkdir -p "$t/svc-docker/src"; echo '{}' > "$t/svc-docker/build.json"; echo '#!/bin/sh' > "$t/svc-docker/build.sh"; echo 'FROM x' > "$t/svc-docker/src/Dockerfile"
g add -A; g commit -qm "svc-docker: new"; dk0=$(g rev-parse HEAD)
echo 'FROM y' > "$t/svc-docker/src/Dockerfile"; g commit -qam "svc-docker: src change"; dk=$(g rev-parse HEAD)
check "docker-only service push -> Ship" ship "" "$dk" "$(bash "$decide" push "$dk0" "$dk" "$t")"
# ... but with a flake it is a render input even before its first dist/ is committed
echo '{}' > "$t/svc-docker/src/flake.nix"; g add -A; g commit -qm "svc-docker: flake"; dkf=$(g rev-parse HEAD)
check "flake without dist -> render" render svc-docker "$dkf" "$(bash "$decide" push "$dk" "$dkf" "$t")"
# ... and a mixed push renders only the service that has something to render
echo v9 > "$t/svc-a/src/app.conf"; rm "$t/svc-docker/src/flake.nix"; echo 'FROM z' > "$t/svc-docker/src/Dockerfile"; g add -A; g commit -qm mixed; mx=$(g rev-parse HEAD)
check "mixed push -> render the dist service only" render svc-a "$mx" "$(bash "$decide" push "$dkf" "$mx" "$t")"

# #2178: a fleet-derived service (src symlink into 1_cloud-configs/dist, like caddy) re-renders on any build.json change
mkdir -p "$t/infra-sec_caddy-t/src" "$t/infra-sec_caddy-t/dist"; echo '{}' > "$t/infra-sec_caddy-t/build.json"; echo '#!/bin/sh' > "$t/infra-sec_caddy-t/build.sh"
ln -s ../../../1_cloud-configs/dist/build-caddy.json "$t/infra-sec_caddy-t/src/build-caddy.json"; echo c > "$t/infra-sec_caddy-t/dist/c"
g add -A; g commit -qm "infra-sec_caddy-t: new"; fl0=$(g rev-parse HEAD)
echo '{"p":2}' > "$t/svc-a/build.json"; g commit -qam "svc-a: build.json again"; fl1=$(g rev-parse HEAD)
check "build.json change renders the fleet-derived service too" render "svc-a infra-sec_caddy-t" "$fl1" "$(bash "$decide" push "$fl0" "$fl1" "$t")"
echo z > "$t/svc-a/src/app.conf"; g commit -qam "svc-a: src only"; fl2=$(g rev-parse HEAD)
check "src-only change does not render the fleet-derived service" render svc-a "$fl2" "$(bash "$decide" push "$fl1" "$fl2" "$t")"
echo '{"q":1}' > "$t/svc-docker/build.json"; g commit -qam "svc-docker: build.json"; fl3=$(g rev-parse HEAD)
check "build.json of a docker-only service still renders the fleet-derived one" render infra-sec_caddy-t "$fl3" "$(bash "$decide" push "$fl2" "$fl3" "$t")"

# #2236: the render commit can sit on top of a newer push that nothing has rendered yet.
kv() { printf '%s\n' "$2" | sed -n "s/^$1=//p"; }
want() { # name output key value
  local got; got=$(kv "$3" "$2"); if [ "$got" = "$4" ]; then echo "PASS $1"; else echo "FAIL $1: $3=$got, want $4"; fail=1; fi; }
mkdir -p "$t/svc-b/src" "$t/svc-b/dist"; echo '{}' > "$t/svc-b/build.json"; echo '#!/bin/sh' > "$t/svc-b/build.sh"
echo v1 > "$t/svc-b/src/c"; echo v1 > "$t/svc-b/dist/c"; g add -A; g commit -qm "svc-b: new"; r0=$(g rev-parse HEAD)
echo r1 > "$t/svc-a/src/app.conf"; g commit -qam "svc-a: src"; ra=$(g rev-parse HEAD)          # push A, handed to render
echo r1 > "$t/svc-b/src/c"; g commit -qam "svc-b: src"; rb=$(g rev-parse HEAD)                 # push B lands meanwhile
echo r1 > "$t/svc-a/dist/app.conf"; g commit -qam "ci(render-dist): svc-a"; rc=$(g rev-parse HEAD)  # A's render, rebased on B
out=$(RENDERED=svc-a RENDERED_FROM=$ra bash "$decide" workflow_dispatch "$r0" "$rc" "$t")
want "stale render commit: ships the rendered part" "$out" action ship+render
want "stale render commit: the unrendered service is left out of Ship" "$out" defer svc-b
want "stale render commit: and is rendered" "$out" services "svc-a svc-b"
want "stale render commit: watermark stops at what was rendered" "$out" mark "$ra"
echo r1 > "$t/svc-b/dist/c"; g commit -qam "ci(render-dist): svc-a svc-b"; rd=$(g rev-parse HEAD)
out=$(WATERMARK=$ra RENDERED="svc-a svc-b" RENDERED_FROM=$rc bash "$decide" workflow_dispatch "$ra" "$rd" "$t")
want "next hand-back ships it, nothing deferred" "$out" action ship
want "next hand-back moves the watermark" "$out" mark "$rd"
# the only service of the range is the unrendered one -> render, no empty Ship
out=$(RENDERED=svc-a RENDERED_FROM=$r0 bash "$decide" workflow_dispatch "$ra" "$rb" "$t")
want "nothing consistent to ship -> render only" "$out" action render
want "render only keeps the watermark" "$out" mark ""
# a docs push while A's render is in flight must not ship A half-built
echo doc > "$t/_shared/lib.nix"; git -C "$t" checkout -q "$ra"; echo doc > "$t/_shared/lib.nix"; g commit -qam docs; dc=$(g rev-parse HEAD)
out=$(WATERMARK=$r0 bash "$decide" push "$ra" "$dc" "$t")
want "docs push during a render: ship with the unrendered deferred" "$out" defer svc-a
want "docs push during a render: keeps the watermark" "$out" mark ""
# a dropped courier run: the next push's range starts at the watermark
g checkout -q "$rb"; echo r2 > "$t/svc-a/src/app.conf"; g commit -qam "svc-a again"; re=$(g rev-parse HEAD)
want "dropped run is recovered from the watermark" "$(WATERMARK=$r0 bash "$decide" push "$rb" "$re" "$t")" services "svc-a svc-b"
out=$(RENDER_FAILED=true RENDERED=svc-a RENDERED_FROM=$ra bash "$decide" workflow_dispatch "$r0" "$rc" "$t")
want "a failed render ships as before" "$out" action ship
want "a failed render defers what it owed" "$out" defer "svc-a svc-b"
want "a failed render keeps the watermark" "$out" mark ""
# #2217: a red render followed by a green one still renders the skipped commit (78e645c7 was skipped once)
g checkout -q "$re"; echo f1 > "$t/svc-a/src/app.conf"; g commit -qam "svc-a: change whose render goes red"; fx=$(g rev-parse HEAD)
out=$(WATERMARK=$re RENDER_FAILED=true RENDERED=svc-a RENDERED_FROM=$fx bash "$decide" workflow_dispatch "$re" "$fx" "$t")
want "red render: the skipped service is deferred" "$out" defer svc-a
want "red render: the watermark stays at the last rendered commit" "$out" mark ""
echo f2 > "$t/svc-b/src/c"; g commit -qam "svc-b: next push"; fy=$(g rev-parse HEAD)
out=$(WATERMARK=$re bash "$decide" push "$fx" "$fy" "$t")
want "next push after a red render renders the skipped service again" "$out" services "svc-a svc-b"
echo f1 > "$t/svc-a/dist/app.conf"; echo f2 > "$t/svc-b/dist/c"; g commit -qam "ci(render-dist): svc-a svc-b"; fz=$(g rev-parse HEAD)
out=$(WATERMARK=$re RENDERED="svc-a svc-b" RENDERED_FROM=$fy bash "$decide" workflow_dispatch "$fx" "$fz" "$t")
want "the green render ships the skipped commit" "$out" action ship
want "and moves the watermark past it" "$out" mark "$fz"
want "nothing is deferred any more" "$out" defer ""
# a hand-dispatched courier with render_failed but no render source still ships as told
want "a hand courier with render_failed ships as told" "$(RENDER_FAILED=true bash "$decide" workflow_dispatch "$re" "$fx" "$t")" mark "$fx"
# mutant: the old failed-render branch (ship and move the watermark) is caught
mut=$(mktemp); sed 's/^if \[ "${RENDER_FAILED:-}" = "true" \] && \[ -n "${RENDERED:-}" \]; then$/if false; then/' "$decide" > "$mut"
grep -q '^if false; then$' "$mut" || { echo "FAIL the failed-render mutant is not a mutant"; fail=1; }
want "the mutant that moves the watermark on a red render is caught" "$(WATERMARK=$re RENDER_FAILED=true RENDERED=svc-a RENDERED_FROM=$fx bash "$mut" workflow_dispatch "$re" "$fx" "$t")" mark "$fx"
rm -f "$mut"

# #2217: a _shared/ change is a render input of every service that consumes it (Ship 51251686427: agents-api's flake copies
# _shared/jev-gate; the _shared push shipped first and the dist drift guard refused agents-api).
g checkout -q -B shared "$re"
mkdir -p "$t/_shared/lib" "$t/_shared/jev-gate" "$t/svc-eng/src" "$t/svc-eng/dist" "$t/svc-jev/src" "$t/svc-jev/dist" "$t/svc-lnk/src" "$t/svc-lnk/dist"
printf '{ x = builtins.readFile ./lib/defaults.json; }\n' > "$t/_shared/engine.nix"; echo '{}' > "$t/_shared/lib/defaults.json"
echo 'v1' > "$t/_shared/jev-gate/gate.py"; echo '{}' > "$t/_shared/peers.json"; echo 'n' > "$t/_shared/notes.md"
for s_ in svc-eng svc-jev svc-lnk; do echo '{}' > "$t/$s_/build.json"; echo '#!/bin/sh' > "$t/$s_/build.sh"; echo d > "$t/$s_/dist/d"; done
printf 'let engine = import ../../_shared/engine.nix; in engine\n' > "$t/svc-eng/src/flake.nix"
printf '{ files = [ ../../_shared/jev-gate ]; }\n' > "$t/svc-jev/src/flake.nix"
ln -s ../../_shared/peers.json "$t/svc-lnk/src/peers.json"
g add -A; g commit -qm "shared consumers"; s0=$(g rev-parse HEAD)
echo '{"a":1}' > "$t/_shared/lib/defaults.json"; g commit -qam "shared: defaults"; s1=$(g rev-parse HEAD)
out=$(bash "$decide" push "$s0" "$s1" "$t")
want "_shared file read by engine.nix (./ relative) renders the engine's consumer" "$out" services svc-eng
want "_shared change with a consumer is handed to render, no Ship" "$out" action render
echo v2 > "$t/_shared/jev-gate/gate.py"; g commit -qam "shared: jev-gate"; s2=$(g rev-parse HEAD)
want "a file under a consumed _shared directory renders its consumer" "$(bash "$decide" push "$s1" "$s2" "$t")" services svc-jev
echo '{"p":1}' > "$t/_shared/peers.json"; g commit -qam "shared: peers"; s3=$(g rev-parse HEAD)
want "a src symlink into _shared makes its service a consumer" "$(bash "$decide" push "$s2" "$s3" "$t")" services svc-lnk
echo m > "$t/_shared/notes.md"; g commit -qam "shared: notes"; s4=$(g rev-parse HEAD)
out=$(bash "$decide" push "$s3" "$s4" "$t")
want "a _shared path nothing consumes ships as before" "$out" action ship
want "a _shared path nothing consumes renders nothing" "$out" services ""
printf '{ x = builtins.readFile ./lib/defaults.json; y = 2; }\n' > "$t/_shared/engine.nix"; g commit -qam "shared: engine"; s5=$(g rev-parse HEAD)
want "engine.nix itself renders its consumer" "$(bash "$decide" push "$s4" "$s5" "$t")" services svc-eng
# the render of a _shared change hands back -> Ship; a hand-back that did not cover the consumer defers it
echo d2 > "$t/svc-eng/dist/d"; g commit -qam "ci(render-dist): svc-eng"; s6=$(g rev-parse HEAD)
want "the consumer's render hands back -> Ship" "$(RENDERED=svc-eng RENDERED_FROM=$s5 bash "$decide" workflow_dispatch "$s4" "$s6" "$t")" action ship
echo e3 > "$t/svc-jev/src/extra"; g add -A; g commit -qm "svc-jev: src"; s7=$(g rev-parse HEAD)
echo v3 > "$t/_shared/jev-gate/gate.py"; g commit -qam "shared: jev-gate again"; s8=$(g rev-parse HEAD)
echo d3 > "$t/svc-jev/dist/d"; g commit -qam "ci(render-dist): svc-jev"; s9=$(g rev-parse HEAD)
out=$(RENDERED=svc-jev RENDERED_FROM=$s7 bash "$decide" workflow_dispatch "$s6" "$s9" "$t")
want "a _shared change after the render's source: nothing consistent to ship, render only" "$out" action render
want "and renders it again" "$out" services svc-jev
# a docs push while a _shared render is in flight leaves the consumer out of Ship
echo n2 > "$t/_shared/notes.md"; g commit -qam docs2; s10=$(g rev-parse HEAD)
want "docs push during a _shared render defers the consumer" "$(WATERMARK=$s6 bash "$decide" push "$s9" "$s10" "$t")" defer svc-jev
# `consumers` mode (cloudy-t-infra's manual-Ship deferral asks it, #2217): only the _shared consumers, no decision lines
c1=$(bash "$decide" consumers "$s0" "$s1" "$t"); [ "$c1" = svc-eng ] && echo "PASS consumers: the engine's consumer" || { echo "FAIL consumers s0..s1: '$c1'"; fail=1; }
c2=$(bash "$decide" consumers "$s1" "$s3" "$t"); [ "$c2" = "svc-jev svc-lnk" ] && echo "PASS consumers: directory and symlink consumers" || { echo "FAIL consumers s1..s3: '$c2'"; fail=1; }
c3=$(bash "$decide" consumers "$s3" "$s4" "$t"); [ -z "$c3" ] && echo "PASS consumers: a _shared path nothing consumes -> none" || { echo "FAIL consumers s3..s4: '$c3'"; fail=1; }
c4=$(bash "$decide" consumers 0000000000000000000000000000000000000000 "$s4" "$t"); [ -z "$c4" ] && echo "PASS consumers: an undiffable range prints nothing" || { echo "FAIL consumers zero: '$c4'"; fail=1; }
# a tester or a doc is never a render input (6e30a4f7 itself: courier-decide.test.sh -> the _shared/test dir ref of another
# tester -> a JSON naming its tester -> oom-priority.json -> engine.nix rendered 114 services, render-dist 51265975733)
mkdir -p "$t/_shared/test"
printf '{"_doc":"guard: _shared/test-defaults.mjs","a":2}\n' > "$t/_shared/lib/defaults.json"
printf 'readFileSync("./lib/defaults.json")\n' > "$t/_shared/test-defaults.mjs"
printf 'for f in _shared/test; do :; done\n' > "$t/_shared/test/scan.test.sh"; printf 'bash ../test-defaults.mjs\n' > "$t/_shared/test/run.sh"
printf 'see ./lib/defaults.json\n' > "$t/_shared/README.md"
g add -A; g commit -qm "shared: testers and docs"; s11=$(g rev-parse HEAD)
echo '// v2' >> "$t/_shared/test-defaults.mjs"; g commit -qam "shared: tester"; s12=$(g rev-parse HEAD)
out=$(bash "$decide" push "$s11" "$s12" "$t")
want "a _shared tester named by a consumed JSON renders nothing" "$out" services ""
want "and ships as before" "$out" action ship
echo '# v2' >> "$t/_shared/test/scan.test.sh"; g commit -qam "shared: test dir"; s13=$(g rev-parse HEAD)
want "a file under _shared/test renders nothing" "$(bash "$decide" push "$s12" "$s13" "$t")" services ""
echo 'more' >> "$t/_shared/README.md"; g commit -qam "shared: doc"; s14=$(g rev-parse HEAD)
want "a _shared doc that names a consumed file renders nothing" "$(bash "$decide" push "$s13" "$s14" "$t")" services ""
printf '{"_doc":"guard: _shared/test-defaults.mjs","a":3}\n' > "$t/_shared/lib/defaults.json"; g commit -qam "shared: defaults again"; s15=$(g rev-parse HEAD)
want "the consumed JSON that names its tester still renders its consumer" "$(bash "$decide" push "$s14" "$s15" "$t")" services svc-eng
# mutant: testers and docs carry edges again -> the tester change fans out to the engine's consumer
mut=$(mktemp); sed 's/function inert(p) { return /function inert(p) { return 0; return /' "$decide" > "$mut"
grep -q 'function inert(p) { return 0; return' "$mut" || { echo "FAIL the inert mutant is not a mutant"; fail=1; }
want "the mutant where testers carry edges is caught" "$(bash "$mut" push "$s11" "$s12" "$t")" services svc-eng
rm -f "$mut"
# mutant: the decision without the _shared consumers ships the engine change at once
mut=$(mktemp); sed 's/; shared_consumers "$from" "$to" | sed .*$/)/' "$decide" > "$mut"
grep -q 'shared_consumers "$from"' "$mut" && { echo "FAIL the _shared mutant is not a mutant"; fail=1; }
want "the mutant without _shared consumers is caught" "$(bash "$mut" push "$s4" "$s5" "$t")" action ship
rm -f "$mut"

# #2412 partial render: svc-p rendered, svc-q did not -> Ship with svc-q deferred, watermark kept, no re-render loop.
for n in p q; do mkdir -p "$t/svc-$n/src" "$t/svc-$n/dist"; echo '{}' > "$t/svc-$n/build.json"; echo '#!/bin/sh' > "$t/svc-$n/build.sh"; echo 1 > "$t/svc-$n/src/c"; echo 1 > "$t/svc-$n/dist/c"; done
g add -A; g commit -qm "svc-p svc-q"; p0=$(g rev-parse HEAD)
echo 2 > "$t/svc-p/src/c"; echo 2 > "$t/svc-q/src/c"; g commit -qam "both src"; p1=$(g rev-parse HEAD)
echo 2 > "$t/svc-p/dist/c"; g commit -qam "ci(render-dist): svc-p"; p2=$(g rev-parse HEAD)
partial() { RENDER_FAILED=svc-q RENDERED=svc-p RENDERED_FROM=$p1 bash "$1" workflow_dispatch "$p0" "$p2" "$t"; }
out=$(partial "$decide")
check "partial render -> ship, nothing re-rendered" ship "" "$p2" "$out"
printf '%s\n' "$out" | grep -qx 'defer=svc-q' && echo "PASS partial render defers only the failed service" || { echo "FAIL partial defer: $out"; fail=1; }
printf '%s\n' "$out" | grep -qx 'mark=' && echo "PASS partial render keeps the watermark" || { echo "FAIL partial mark: $out"; fail=1; }
pm="$t/decide-mutant.sh"; sed "s/^  ''|true|false) ;;\$/  *) ;;/" "$decide" > "$pm"
cmp -s "$pm" "$decide" && { echo "FAIL the partial mutant is not a mutant"; fail=1; }
partial "$pm" | grep -qx 'action=ship' && { echo "FAIL the mutant that drops the partial case went unnoticed"; fail=1; } || echo "PASS the mutant that drops the partial case is caught"

[ "$fail" = 0 ] && echo "courier-decide: all cases pass" || { echo "courier-decide: FAILED"; exit 1; }
