#!/bin/sh
# git-partial-sync.sh sync <worktree> <origin-url> <gitea-url|->  |  resolve <volume-root>      (#2239)
# ops_git-sync's half of the partial clones; the only place allowed to move objects (readers have transports off).
#   sync    an existing clone: fetch + hard reset to origin/main (and refresh the gitea promisor, if it has one).
#           A new clone with a gitea url: init, gitea promisor blob:none, fetch gitea, fetch origin, checkout,
#           every HEAD blob verified local. Any failure (gitea down, a blob it cannot serve) or "-": full clone.
#   resolve every partial clone under the root: each missing object must be reachable from a tip the promisor
#           advertises. One that is not (history rewritten) is backfilled now, from the promisor or origin;
#           one that neither serves is UNRESOLVABLE. Exit 1 on any UNRESOLVABLE or unreachable promisor.
set -u
export GIT_TERMINAL_PROMPT=0
NOF="-c protocol.allow=never"

head_local() {   # no HEAD blob may be missing (checked with every transport off)
  ! git -C "$1" ls-tree -r HEAD | awk '$2=="blob"{print $3}' \
    | git $NOF -C "$1" cat-file --batch-check | grep -q ' missing$'
}

blobless_clone() {   # <dir> <origin> <gitea>
  git init -q -b main "$1" && git -C "$1" remote add origin "$2" && git -C "$1" remote add gitea "$3" \
    && git -C "$1" config core.repositoryformatversion 1 && git -C "$1" config extensions.partialclone gitea \
    && git -C "$1" config remote.gitea.promisor true && git -C "$1" config remote.gitea.partialclonefilter blob:none \
    && git -C "$1" fetch -q gitea && git -C "$1" fetch -q origin \
    && git -C "$1" checkout -q -B main --track origin/main && head_local "$1"
}

sync_one() {   # <dir> <origin> <gitea|->
  if [ -d "$1/.git" ]; then
    rm -f "$1/.git/index.lock"
    git -C "$1" remote set-url origin "$2" || return 1
    if [ -n "$(git -C "$1" config --get extensions.partialclone)" ]; then
      git -C "$1" fetch -q gitea || echo "WARN: $1: promisor fetch failed"
    fi
    git -C "$1" fetch -q origin main && git -C "$1" reset -q --hard origin/main
    return
  fi
  if [ "$3" != - ]; then
    if blobless_clone "$1" "$2" "$3"; then echo "$1: blobless clone, promisor $3"; return 0; fi
    echo "WARN: $1: blobless clone failed, taking a full clone"
    rm -rf "$1"
  fi
  git clone -q "$2" "$1"
}

missing() {   # <dir> <rev-list args>: ids of the absent objects, sorted
  d=$1; shift
  git $NOF -C "$d" rev-list --objects --missing=print "$@" | sed -n 's/^?//p' | sort -u
}

resolve_one() {   # <dir>
  d=$1; P=$(git -C "$d" config --get extensions.partialclone); url=$(git -C "$d" remote get-url "$P")
  W=$(mktemp -d)
  git -C "$d" fetch -q "$P" && git -C "$d" ls-remote --heads --tags "$url" > "$W/adv" && [ -s "$W/adv" ] \
    || { echo "RESOLVE $d: FAIL promisor $url unreachable"; rm -rf "$W"; return 1; }
  awk '{print $1}' "$W/adv" | git $NOF -C "$d" cat-file --batch-check='%(objectname) %(objecttype)' \
    | awk '$2=="commit"||$2=="tag"{print $1}' > "$W/tips"
  missing "$d" --all --reflog --indexed-objects > "$W/missing"
  : > "$W/served"
  [ -s "$W/tips" ] && missing "$d" $(cat "$W/tips") > "$W/served"
  comm -23 "$W/missing" "$W/served" > "$W/risk"
  n=0
  while read -r o; do
    git -C "$d" cat-file -p "$o" >/dev/null 2>&1 < /dev/null \
      || git -C "$d" fetch -q --no-write-fetch-head origin "$o" >/dev/null 2>&1 < /dev/null
    if git $NOF -C "$d" cat-file -e "$o" 2>/dev/null; then n=$((n + 1)); else echo "RESOLVE $d: UNRESOLVABLE $o"; fi
  done < "$W/risk"
  total=$(grep -c . "$W/missing"); risk=$(grep -c . "$W/risk")
  echo "RESOLVE $d: missing $total, no longer advertised $risk, backfilled $n"
  rm -rf "$W"
  [ "$n" = "$risk" ]
}

case "${1:-}" in
  sync) sync_one "$2" "$3" "$4" ;;
  resolve)
    rc=0; seen=0
    for r in "$2"/*/; do
      r=${r%/}
      [ -d "$r/.git" ] && [ -n "$(git -C "$r" config --get extensions.partialclone)" ] || continue
      seen=$((seen + 1))
      resolve_one "$r" || rc=1
    done
    echo "RESOLVE $2: $seen partial clone(s), rc=$rc"
    exit $rc ;;
  *) echo "usage: sync <dir> <origin> <gitea|-> | resolve <root>"; exit 2 ;;
esac
