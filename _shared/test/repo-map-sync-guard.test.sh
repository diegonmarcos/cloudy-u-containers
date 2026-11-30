#!/bin/sh
# Mutation test for repo-map-sync-guard.sh: a stale REPO_MAP (old repo name) in either DAG copy must go red.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$HERE/../.."
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
P=0; F=0
ok() { P=$((P+1)); echo "  ok   $1"; }; bad() { F=$((F+1)); echo "  FAIL $1"; }
mk() { rm -rf "$T/r"; mkdir -p "$T/r/user-ai_cloud-cgc-pub-mcp/dist/compose" "$T/r/infra-obs_dagu/src/dags" "$T/r/infra-obs_dagu/dist/assets/dags"
  cp "$ROOT/user-ai_cloud-cgc-pub-mcp/build.json" "$T/r/user-ai_cloud-cgc-pub-mcp/"
  cp "$ROOT/user-ai_cloud-cgc-pub-mcp/dist/compose/docker-compose.yml" "$T/r/user-ai_cloud-cgc-pub-mcp/dist/compose/"
  cp "$ROOT/infra-obs_dagu/src/dags/ops_git-sync.yaml" "$T/r/infra-obs_dagu/src/dags/"
  cp "$ROOT/infra-obs_dagu/dist/assets/dags/ops_git-sync.yaml" "$T/r/infra-obs_dagu/dist/assets/dags/"; }
run() { sh "$HERE/repo-map-sync-guard.sh" "$T/r" >"$T/out" 2>&1; }
mk; run && ok "in-sync tree: green" || { bad "false positive"; cat "$T/out"; }
mk; sed -i 's/cloudy-h-webapps-desk:cloudy-h-webapps-desk/cloudy-h-webapps:cloudy-h-webapps/' "$T/r/infra-obs_dagu/src/dags/ops_git-sync.yaml"
run && bad "MUTATION stale src DAG not caught" || ok "mutation: stale src REPO_MAP turns red"
mk; sed -i 's/z-archived_Projects-labtools:z-archived_Projects-labtools/Projects-labtools:Projects-labtools/' "$T/r/infra-obs_dagu/dist/assets/dags/ops_git-sync.yaml"
run && bad "MUTATION stale dist DAG not caught" || ok "mutation: stale dist REPO_MAP turns red"
echo "repo-map-sync-guard.test: $P passed, $F failed"; [ "$F" -eq 0 ]
