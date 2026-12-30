#!/bin/bash
# Guards for the C3 Containers data: every container declares group+category, no overlap, Infra
# category order, and the generated JSON names exactly the containers the build.json files declare.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
OUT="$(mktemp -d)"; trap 'rm -r "$OUT"' EXIT
node "$HERE/../code/containers-declared.mjs" "$ROOT" "$OUT/c.json"
node "$HERE/../code/containers-guard.mjs" "$ROOT" "$OUT/c.json"
# mutation: a stale name in the served JSON must be caught
jq '.containers += [{"name":"ghost-container"}]' "$OUT/c.json" > "$OUT/stale.json"
if node "$HERE/../code/containers-guard.mjs" "$ROOT" "$OUT/stale.json" 2>/dev/null; then echo "FAIL: stale name not caught"; exit 1; fi
# mutation: a missing container must be caught
jq '.containers |= .[1:]' "$OUT/c.json" > "$OUT/miss.json"
if node "$HERE/../code/containers-guard.mjs" "$ROOT" "$OUT/miss.json" 2>/dev/null; then echo "FAIL: missing name not caught"; exit 1; fi
# #2482 tree mutants: each one must be caught
mut() {
  node --input-type=module -e '
    import { treeErrors } from "'"$HERE"'/../code/containers-guard.mjs";
    import { loadTree } from "'"$HERE"'/../code/containers-declared.mjs";
    const t = loadTree(process.argv[1]); eval(process.argv[2]);
    process.exit(treeErrors(process.argv[1], t).length ? 1 : 0);' "$ROOT" "$1"
}
mut '0' || { echo "FAIL: the unmutated tree is red"; exit 1; }
for m in 't.containers.map["AGI"]="nope"' 't.containers.map["Net-Mesh"]="net-mesh"; delete t.containers.leaf["hickory-dns"]' \
         't.containers.leaf["hickory-dns"]="agi"' 't.nodes.find(n=>n.id==="ops").parent="ghost"' 'delete t.containers.map["Me"]' \
         't.declare.apk["ac_cloud-c3"]="infra"' 't.declare.dag.pop()' \
         'delete t.nodes[3].colour' 't.nodes[0].extra=1' 'delete t.declare.deb' 't.declare.deb["da_my-ai"]="nope"'; do
  if mut "$m"; then echo "FAIL: tree mutant not caught: $m"; exit 1; fi
done
echo "test-containers-guard: OK"
