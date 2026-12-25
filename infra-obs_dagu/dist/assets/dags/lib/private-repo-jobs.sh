#!/bin/sh
# private-repo-jobs.sh — #2437 the jobs that left the private data repos' GitHub Actions, run on the fleet (private compute).
# Runs inside a throwaway node:22-alpine container (ops_private-repo-jobs.yaml); private data is read and written only here.
#   backlog   cloud-me-pvt-tasks: the steps of the former backlog-build job: build-root-index.sh, the metadata test, commit
#             "backlog: regenerate site", push. A red build or test pushes nothing and fails the run.
#   guard     the private-repo Actions guard (_git-repos-master 9_others/ci-guards) over the workflows of every declared repo.
# coreutils, sed, grep: the metadata test's mutations need the GNU tools a runner has (busybox leaves 9 of them unproven).
# Env: WORK (clone volume), KEY (ssh key), GIT_BASE (default git@github.com:diegonmarcos), DRY=1 (no push). Guard: test_ops_private-repo-jobs.py.
set -eu
WORK="${WORK:-/work}"
GIT_BASE="${GIT_BASE:-git@github.com:diegonmarcos}"
export GIT_SSH_COMMAND="ssh -i ${KEY:-/k/vault_id_rsa} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
[ -n "${NO_APK:-}" ] || apk add -q --no-progress bash git openssh-client curl coreutils sed grep findutils python3 py3-yaml

backlog() {
  d="$WORK/cloud-me-pvt-tasks"
  [ -d "$d/.git" ] || git clone -q --depth 1 "$GIT_BASE/cloud-me-pvt-tasks.git" "$d"
  cd "$d"
  for i in 1 2 3; do
    git fetch -q --depth 1 origin main
    git reset -q --hard FETCH_HEAD
    git clean -qfd
    bash 4___ASSETS___/4.1.Bin/build-root-index.sh
    bash 4___ASSETS___/4.1.Bin/test-backlog-metadata.sh
    git add -A
    if git diff --cached --quiet; then echo "backlog: generated output already current"; return 0; fi
    git -c user.name=backlog-build -c user.email=noreply@users.noreply.github.com \
      commit -q -m "backlog: regenerate site" -m "Local-Verified: backlog-metadata"
    if [ -n "${DRY:-}" ]; then git show --stat --format=%s HEAD; return 0; fi
    if git push -q origin HEAD:main; then echo "backlog: pushed $(git rev-parse --short HEAD)"; return 0; fi
    echo "backlog: main moved, rebuilding from the new head (attempt $i)"
  done
  echo "backlog: push refused 3 times" >&2
  return 1
}

guard() {
  g="$WORK/guard"; rm -rf "$g"; mkdir -p "$g/repos"
  git clone -q --depth 1 "$GIT_BASE/_git-repos-master.git" "$g/master"
  G="$g/master/9_others/ci-guards"
  for r in $(python3 "$G/private-repo-actions-guard.py" --repos); do
    git clone -q --depth 1 --filter=blob:none --no-checkout "$GIT_BASE/$r.git" "$g/repos/$r"
    git -C "$g/repos/$r" sparse-checkout set --no-cone '/.github/workflows/'
    git -C "$g/repos/$r" checkout -q
  done
  python3 "$G/private-repo-actions-guard.py" "$g/repos"
}

case "${1:-}" in
  backlog) backlog ;;
  guard) guard ;;
  *) echo "usage: $0 backlog|guard" >&2; exit 2 ;;
esac
