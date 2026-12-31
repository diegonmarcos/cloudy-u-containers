#!/bin/sh
# private-repo-jobs.sh — #2437 the jobs that left the private data repos' GitHub Actions, run on the fleet (private compute).
# Runs inside a throwaway node:22-alpine container (ops_private-repo-jobs.yaml); private data is read and written only here.
#   backlog   cloud-me-pvt-tasks: the steps of the former backlog-build job: build-root-index.sh, the metadata test, commit
#             "backlog: regenerate site", push. A red build or test pushes nothing and fails the run.
#   guard     the private-repo Actions guard (_git-repos-master 9_others/ci-guards) over the workflows of every declared repo.
# coreutils, sed, grep: the metadata test's mutations need the GNU tools a runner has (busybox leaves 9 of them unproven).
# #2492: only Gitea holds repositories. Every run clones from Gitea into WORK, a tmpfs that dies with the container. A push goes
# to GitHub (Gitea mirrors are pull-only). A mirror that lags GitHub is topped up from GitHub into the same tmpfs, so a busy
# repo never starves the build.
# Env: WORK (scratch), KEY (ssh key), GIT_BASE (Gitea), PUSH_BASE (GitHub), GITEA_TOKEN, DRY=1 (no push). Guard: test_ops_private-repo-jobs.py.
set -eu
WORK="${WORK:-/work}"
GIT_BASE="${GIT_BASE:-http://10.0.0.6:3002/diego}"
PUSH_BASE="${PUSH_BASE:-git@github.com:diegonmarcos}"
# the Gitea credential is read from the environment by git itself: never in a URL or on a command line
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.http://10.0.0.6:3002.helper
export GIT_CONFIG_VALUE_0='!f() { echo username=x-token; echo "password=$GITEA_TOKEN"; }; f'
export GIT_SSH_COMMAND="ssh -i ${KEY:-/k/vault_id_rsa} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
[ -n "${NO_APK:-}" ] || apk add -q --no-progress bash git openssh-client curl coreutils sed grep findutils python3 py3-yaml

backlog() {
  d="$WORK/cloud-me-pvt-tasks"
  [ -d "$d/.git" ] || git clone -q --depth 1 "$GIT_BASE/cloud-me-pvt-tasks.git" "$d"
  cd "$d"
  git remote set-url --push origin "$PUSH_BASE/cloud-me-pvt-tasks.git"
  for i in 1 2 3; do
    git fetch -q --depth 1 origin main
    upstream=$(git ls-remote "$PUSH_BASE/cloud-me-pvt-tasks.git" refs/heads/main | cut -f1)
    if [ "$upstream" != "$(git rev-parse FETCH_HEAD)" ]; then
      echo "backlog: the Gitea mirror is behind GitHub, fetching the newer commits"
      git fetch -q --depth 1 "$PUSH_BASE/cloud-me-pvt-tasks.git" main
    fi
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

# the clone source of one repo: its Gitea mirror; a repo Gitea does not mirror (the vault is excluded by policy) is read from
# GitHub into the same tmpfs
source_of() {
  if git ls-remote "$GIT_BASE/$1.git" HEAD >/dev/null 2>&1; then echo "$GIT_BASE/$1.git"
  else echo "guard: $1 is not mirrored in Gitea, reading it from GitHub" >&2; echo "$PUSH_BASE/$1.git"; fi
}

guard() {
  g="$WORK/guard"; rm -rf "$g"; mkdir -p "$g/repos"
  git clone -q --depth 1 "$(source_of _git-repos-master)" "$g/master"
  G="$g/master/9_others/ci-guards"
  for r in $(python3 "$G/private-repo-actions-guard.py" --repos); do
    git clone -q --depth 1 --filter=blob:none --no-checkout "$(source_of "$r")" "$g/repos/$r"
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
