#!/bin/sh
# gh-token-repo.sh — #2455 set the vault's GitHub token as an Actions secret in every declared repo (ops_gh-token-repo.yaml).
# Runs in a throwaway alpine container, fed on stdin. What goes where is declared in the vault's
# Shared/configs/delivery/github-token-consumers.json (names and repos only).
# The value arrives as GH_TOKEN, goes to `gh secret set` on stdin, and is never printed, written or passed as an argument.
# Env: GH_TOKEN, CHANGED=1 (value differs from the last delivery: set everywhere and run the propagate workflow),
# DRY=1 (list targets, set nothing). Exit 1 when a repo lacks the secret afterwards. Guard: test_ops_gh-token-repo.py.
set -eu
[ -n "${GH_TOKEN:-}" ] || { echo "ERROR: GH_TOKEN is not provisioned"; exit 1; }
[ -n "${NO_APK:-}" ] || apk add -q --no-progress github-cli jq
OWNER=diegonmarcos
raw() { gh api -H 'Accept: application/vnd.github.raw' "repos/$1/$2/contents/$3"; }
# #2517 the vault's Shared/ is becoming Secrets/: the new path first, the old one until it is dropped.
m=configs/delivery/github-token-consumers.json
manifest=$(raw "$OWNER" cloud-me-pvt-vault "Secrets/$m" 2>/dev/null) || manifest=$(raw "$OWNER" cloud-me-pvt-vault "Shared/$m")
get() { printf '%s' "$manifest" | jq -er ".secrets[0].$1"; }
name=$(get name); owner=$(get owner)
[ "$(get runtime_env)" = GITHUB_TOKEN ] || { echo "ERROR: the manifest names a variable this job is not given"; exit 1; }
list=$(raw "$owner" "$(get repos_from.repo)" "$(get repos_from.path)")
repos=$(printf '%s\n' "$list" | awk '$1 != "" && $1 !~ /^#/ {print $1}')
[ -n "$repos" ] || { echo "ERROR: empty repo list"; exit 1; }
present() { gh api --silent "repos/$owner/$1/actions/secrets/$name" >/dev/null 2>&1; }

n=0; set_count=0; missing=0
for r in $repos; do
  n=$((n+1))
  if [ -n "${DRY:-}" ]; then echo "target $r"; continue; fi
  if [ "${CHANGED:-}" = 1 ] || ! present "$r"; then
    if printf '%s' "$GH_TOKEN" | gh secret set "$name" --repo "$owner/$r" >/dev/null; then
      echo "set $r"; set_count=$((set_count+1))
    else
      echo "MISSING $r"; missing=$((missing+1)); continue
    fi
  fi
  if ! present "$r"; then echo "MISSING $r"; missing=$((missing+1)); fi
done
if [ -n "${DRY:-}" ]; then echo "dry run: $name would go to $n repo(s); nothing set"; exit 0; fi
echo "$name: $n repo(s), set in $set_count, missing in $missing"
[ "$missing" -eq 0 ] || exit 1
if [ "${CHANGED:-}" = 1 ]; then
  gh api -X POST "repos/$owner/$(get workflow.repo)/actions/workflows/$(get workflow.file)/dispatches" -f ref=main
  echo "dispatched $(get workflow.file)"
fi
