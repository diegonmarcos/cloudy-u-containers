#!/bin/sh
# repo-clone-cleanup.sh — #2492 one-off removal of what the switched consumers left behind. Run by ops_repo-clone-cleanup in a
# throwaway alpine/git container: the volumes are mounted under $ROOT, backups go to $BACKUP. APPLY=no (default) only reports.
#   hermes       the old toolchain and nixroot hidden under the cache mounts of hermes-agent-data: rebuildable caches, removed
#                only when the cache volume is seeded and holds every entry of the old directory.
#   openclaw     the workspace repository OpenClaw initialised, only while it has no commit; archived first.
#   antigravity  each clone under git/ that is clean, has no ignored file, stash or unpushed commit; archived first. Any
#                other clone is kept and listed.
# Guard: test_ops_repo-clone-cleanup.py.
set -eu
ROOT="${ROOT:-/v}"
BACKUP="${BACKUP:-/bk}"
APPLY="${1:-no}"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*' GIT_OPTIONAL_LOCKS=0

size() { du -sk "$1" 2>/dev/null | cut -f1; }

hidden_cache() { # <name>
  old="$ROOT/hermes-data/$1" new="$ROOT/cache-$1"
  [ -d "$old" ] && [ -n "$(ls -A "$old")" ] || { echo "hermes/$1: nothing hidden"; return 0; }
  [ -e "$new/.seeded" ] || { echo "KEPT hermes/$1: the cache volume is not seeded"; return 0; }
  for e in $(ls -A "$old"); do
    [ -e "$new/$e" ] || { echo "KEPT hermes/$1: $e is not in the cache volume"; return 0; }
  done
  echo "hermes/$1: $(size "$old") KiB hidden"
  [ "$APPLY" = yes ] || return 0
  find "$old" -mindepth 1 -delete
  echo "REMOVED hermes/$1"
}

archive() { # <dir> <name>: archived and read back before anything is removed
  mkdir -p "$BACKUP"
  tar czf "$BACKUP/$2.tgz" -C "$1" .
  tar tzf "$BACKUP/$2.tgz" >/dev/null
  echo "archived $2.tgz sha256 $(sha256sum "$BACKUP/$2.tgz" | cut -d' ' -f1)"
}

openclaw() {
  r="$ROOT/openclaw/workspace"
  [ -d "$r/.git" ] || { echo "openclaw: no repository"; return 0; }
  n=$(git -C "$r" rev-list --all --count) || { echo "KEPT openclaw: unreadable repository"; return 0; }
  [ "$n" = 0 ] || { echo "KEPT openclaw: $n commits"; return 0; }
  echo "openclaw: empty workspace repository"
  [ "$APPLY" = yes ] || return 0
  archive "$r/.git" openclaw-workspace-git
  rm -rf "$r/.git"
  echo "REMOVED openclaw/workspace/.git"
}

antigravity() {
  for r in "$ROOT"/antigravity/git/*; do
    [ -d "$r/.git" ] || continue
    name=${r##*/}
    status=$(git -C "$r" status --porcelain --ignored) && stash=$(git -C "$r" stash list) \
      && ahead=$(git -C "$r" log --branches HEAD --not --remotes --oneline) || { echo "KEPT antigravity/$name: unreadable"; continue; }
    [ -z "$status$stash$ahead" ] || { echo "KEPT antigravity/$name: local changes, ignored files, stash or unpushed commits"; continue; }
    echo "antigravity/$name: clean, $(size "$r") KiB"
    [ "$APPLY" = yes ] || continue
    archive "$r" "antigravity-$name"
    rm -rf "$r"
    echo "REMOVED antigravity/$name"
  done
}

hidden_cache toolchain
hidden_cache nixroot
openclaw
antigravity
