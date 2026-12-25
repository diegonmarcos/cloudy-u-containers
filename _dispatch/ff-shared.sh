#!/bin/sh
# #2380 keep the shared checkouts current: fetch and fast-forward only. fire.sh runs it before every dispatch and
# cloudy-ai-claude-api's start.sh at boot (prep.sh adds a slot's worktree from the checkout's LOCAL main).
# Usage: ff-shared.sh <tree> [repo-dir...]     no repo = every checkout directly under <tree>
# A checkout that is dirty (untracked files count), off main or diverged is refused and left as it is.
# Exit 0 = every named checkout is current; 1 = at least one was refused or could not be fetched.
# Guard: test-dispatch-fail-opens.sh beside this file.
set -u
TREE=${1:?usage: ff-shared.sh <tree> [repo-dir...]}
shift
TREE=$(cd "$TREE" && pwd) || exit 1
if [ $# -eq 0 ]; then
  for d in "$TREE"/*/; do d=${d%/}; [ -d "$d/.git" ] && set -- "$@" "${d##*/}"; done
fi

# every git call runs as the checkout's owner: a root caller would leave root-owned objects the agents cannot write
g() {
  if [ "$(id -u)" = 0 ] && [ "$OWNER" != 0:0 ]; then
    HOME=$R setpriv --reuid="${OWNER%:*}" --regid="${OWNER#*:}" --clear-groups git -C "$R" "$@"
  else
    git -C "$R" "$@"
  fi
}

one() {
  R=$TREE/$1
  [ -d "$R/.git" ] || { echo "ff-shared: $1: not a checkout, skipped"; return 0; }
  OWNER=$(stat -c %u:%g "$R/.git")
  g remote get-url origin >/dev/null 2>&1 || { echo "ff-shared: $1: no origin, skipped"; return 0; }
  br=$(g symbolic-ref -q --short HEAD)
  [ "$br" = main ] || { echo "ff-shared: $1: REFUSED, checked out on '${br:-detached HEAD}', not main"; return 1; }
  dirty=$(g --no-optional-locks status --porcelain --ignore-submodules=all 2>&1) || { echo "ff-shared: $1: REFUSED, status failed: $dirty"; return 1; }
  [ -z "$dirty" ] || { echo "ff-shared: $1: REFUSED, dirty tree ($(printf '%s\n' "$dirty" | wc -l) path(s))"; return 1; }
  g fetch -q origin main >/dev/null 2>&1 || { echo "ff-shared: $1: fetch failed, left at $(g rev-parse --short HEAD)"; return 1; }
  g merge -q --ff-only origin/main >/dev/null 2>&1 || { echo "ff-shared: $1: REFUSED, cannot fast-forward to origin/main (local commits)"; return 1; }
  if [ -f "$R/.gitmodules" ]; then
    g submodule update --init --recursive -q >/dev/null 2>&1 || echo "ff-shared: $1: submodule update failed"
  fi
  behind=$(g rev-list --count HEAD..origin/main)
  [ "$behind" = 0 ] || { echo "ff-shared: $1: still $behind behind"; return 1; }
  echo "ff-shared: $1: current at $(g rev-parse --short HEAD)"
}

rc=0
for r in "$@"; do
  if command -v flock >/dev/null 2>&1 && [ -d "$TREE/$r/.git" ]; then
    # the lock every git write in a shared checkout takes
    L=$TREE/$r/.git/agents.lock
    [ -e "$L" ] || { : > "$L"; chown "$(stat -c %u:%g "$TREE/$r/.git")" "$L" 2>/dev/null; }
    ( flock -w "${FF_LOCK_WAIT:-600}" 9 || { echo "ff-shared: $r: lock busy, skipped"; exit 1; }; one "$r" ) 9< "$L" || rc=1
  else
    one "$r" || rc=1
  fi
done
exit "$rc"
