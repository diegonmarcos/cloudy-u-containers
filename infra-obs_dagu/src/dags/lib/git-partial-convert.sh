#!/bin/sh
# git-partial-convert.sh <worktree> <promisor-url> [--apply]      (#2239 D2-alt, Fable Dedupe item 1 + amendment)
#
# Converts ONE full clone in place into a blob:none partial clone whose promisor is a second remote
# "gitea" (the current-name Gitea mirror; origin is left untouched: no promisor, no filter).
# Nothing is ever lost:
#   - keep pack: every object that is local-only (refs gitea does not advertise, stash, reflogs, index,
#     unreachable) plus every blob of HEAD and of the index stays local, in a .keep pack;
#   - drop set: only history-only blobs reachable from a tip Gitea ADVERTISES right now (ls-remote),
#     proven per object before anything changes; Gitea is a full mirror, so it holds each one;
#   - the dry run (default) writes nothing in the repo: ls-remote only, proofs computed locally;
#   - --apply moves the dropped blobs to a holding pack inside .git first, proves refs, stash,
#     git status and the worktree checksum identical and fsck clean with every transport refused
#     (a missing object cannot be papered over by a lazy fetch), and only then deletes the holding
#     pack. Any failed proof restores the holding pack and the config: the repo is full again.
# Exit codes: 0 converted / proven (dry run) / already partial / nothing to drop; 3 KEEP (refused:
# nothing changed, or restored); 4 restore failed (holding pack left in place, named: never delete it).
set -u
R=${1:?worktree}; URL=${2:?promisor url}; MODE=${3:-dry}
P=${PROMISOR_REMOTE:-gitea}
FLOOR_KB=${MIN_FREE_KB:-11718750}          # ship floor 12 GB (12e9 B): never cross it, even transiently
G="git -C $R"
NOF="-c protocol.allow=never"
die() { echo "PARTIAL $R: KEEP — $*"; exit 3; }
v=$(git version | awk '{print $3}'); vM=${v%%.*}; vm=${v#*.}; vm=${vm%%.*}
[ "$vM" -gt 2 ] || { [ "$vM" = 2 ] && [ "$vm" -ge 43 ]; } || die "git $v lacks repack --filter-to (needs 2.43+)"
gd=$($G rev-parse --absolute-git-dir 2>/dev/null) || die "not a git repo"
[ -z "$($G config --get extensions.partialclone)" ] || { echo "PARTIAL $R: already partial ($($G config --get extensions.partialclone))"; exit 0; }
[ "$($G rev-parse --is-shallow-repository)" = false ] || die "shallow clone"
for l in index.lock HEAD.lock config.lock packed-refs.lock shallow.lock; do [ -e "$gd/$l" ] && die "git lock $l present (repo busy)"; done
[ -z "$(find "$gd/refs" -name '*.lock' 2>/dev/null | head -1)" ] || die "ref lock present (repo busy)"
[ "$($G worktree list --porcelain | grep -c '^worktree ')" = 1 ] || die "linked worktrees present (dispatch slots)"
if [ -n "${IDLE_MIN:-}" ] && [ -n "$(find "$gd/index" "$gd/HEAD" "$gd/logs/HEAD" -newermt "-${IDLE_MIN} minutes" 2>/dev/null | head -1)" ]; then
  die "repo used in the last $IDLE_MIN min (not idle)"
fi
if $G remote get-url "$P" >/dev/null 2>&1; then
  [ "$($G remote get-url "$P")" = "$URL" ] || die "remote $P exists with another URL"
fi
S=${WORK:-$gd/partial-convert}
[ -e "$S/held" ] && die "a holding pack from an earlier run is present ($S/held): resolve it first"
mkdir -p "$S" || die "cannot create work dir $S"

# B: snapshot before
$G for-each-ref --format='%(objectname) %(refname)' > "$S/refs.before"
$G stash list --format='%H %gs' > "$S/stash.before"
$G status --porcelain=v2 --untracked-files=all > "$S/status.before"
tree_sum() { ( cd "$R" && find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 sha256sum ) | sha256sum; }
tree_sum > "$S/tree.before"

# T: the promisor's advertised tips (read-only); only tips this clone already has are used
if ! GIT_TERMINAL_PROMPT=0 git ls-remote --heads --tags "$URL" > "$S/adv" 2>"$S/adv.err"; then
  m=$(head -c 200 "$S/adv.err"); rm -rf "$S"; die "promisor $URL unreachable ($m)"
fi
[ -s "$S/adv" ] || { rm -rf "$S"; die "promisor $URL advertises no refs"; }
awk '{print $1}' "$S/adv" | sort -u | $G cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null \
  | awk '$2=="commit"||$2=="tag"{print $1}' > "$S/tips"
[ -s "$S/tips" ] || { rm -rf "$S"; die "none of the promisor's tips is in this clone (unrelated or rewritten history)"; }

# K: keep = local-only objects relative to the promisor tips + HEAD and index blobs + unreachable
$G cat-file --batch-all-objects --batch-check='%(objectname) %(objecttype)' > "$S/all.before"
{ $G rev-list --objects --all --reflog --indexed-objects --not $(cat "$S/tips")
  $G ls-tree -r HEAD | awk '$2=="blob"{print $3}'
  $G ls-files -s | awk '{print $2}'
  $G fsck --unreachable --no-reflogs --no-progress 2>/dev/null | awk '{print $3}'; } | cut -c1-40 | sort -u > "$S/keep.lst"
# P: drop = local blobs not kept; every one must be reachable from an advertised promisor tip
$G rev-list --objects $(cat "$S/tips") | cut -c1-40 | sort -u > "$S/promisor.lst"
awk '$2=="blob"{print $1}' "$S/all.before" | sort > "$S/blobs"
comm -23 "$S/blobs" "$S/keep.lst" > "$S/drop.lst"
NP=$(comm -23 "$S/drop.lst" "$S/promisor.lst" | grep -c .)
[ "$NP" = 0 ] || { rm -rf "$S"; die "$NP blob(s) to drop are not reachable from the promisor's advertised tips"; }
ND=$(grep -c . "$S/drop.lst")
BS=$(du -sk "$gd/objects" | cut -f1)
DS=$($G cat-file --batch-check='%(objectsize:disk)' < "$S/drop.lst" | awk '{s+=$1} END{printf "%d", s/1024}')
echo "PARTIAL $R: proven — $ND history-only blob(s) (${DS} KiB on disk) reachable from $P ($URL); keep $(grep -c . "$S/keep.lst") object(s); objects ${BS} KiB"
[ "$ND" -gt 0 ] || { echo "PARTIAL $R: nothing to drop"; rm -rf "$S"; exit 0; }
if [ "$MODE" != --apply ]; then rm -rf "$S"; echo "PARTIAL $R: DRY-RUN, nothing changed"; exit 0; fi

FREE=$(df -Pk "$gd" | awk 'NR==2{print $4}')
[ $((FREE - BS)) -gt "$FLOOR_KB" ] || { rm -rf "$S"; die "free ${FREE} KiB minus objects ${BS} KiB would cross the floor ${FLOOR_KB} KiB"; }

# A: keep pack, promisor remote, filtered repack (dropped blobs to a holding pack until proven)
$G repack -d -q || { rm -rf "$S"; die "incremental repack of loose objects failed (nothing changed)"; }
cp -p "$gd/config" "$S/config.before"
restore() {   # back to a full clone: holding pack returned, our markers and config removed
  for f in "$S"/held/*; do [ -e "$f" ] || continue
    cp -p "$f" "$gd/objects/pack/" || { echo "PARTIAL $R: RESTORE FAILED — holding pack left in $S/held (never delete it): $1"; exit 4; }
  done
  [ -f "$S/markers" ] && while read -r k; do rm -f "$k"; done < "$S/markers"
  cp -p "$S/config.before" "$gd/config"
  git $NOF -C "$R" fsck --connectivity-only --no-progress >/dev/null 2>&1 \
    || { echo "PARTIAL $R: RESTORE FAILED fsck — holding pack left in $S/held (never delete it): $1"; exit 4; }
  rm -rf "$S"
  echo "PARTIAL $R: KEEP — $1 (restored: full clone again, fsck clean)"; exit 3
}
h=$($G pack-objects -q "$gd/objects/pack/pack" < "$S/keep.lst") || restore "keep pack failed"
: > "$gd/objects/pack/pack-$h.keep"; echo "$gd/objects/pack/pack-$h.keep" >> "$S/markers"
$G remote get-url "$P" >/dev/null 2>&1 || $G remote add "$P" "$URL" || restore "remote add failed"
{ $G config core.repositoryformatversion 1 && $G config extensions.partialclone "$P" \
  && $G config "remote.$P.promisor" true && $G config "remote.$P.partialclonefilter" blob:none; } || restore "config failed"
mkdir -p "$S/held"
$G repack -a -d -q --filter=blob:none --filter-to="$S/held/pack" || restore "filtered repack failed"
for p in "$gd"/objects/pack/pack-*.pack; do b=${p%.pack}
  [ -e "$b.keep" ] || [ -e "$b.promisor" ] || { : > "$b.promisor"; echo "$b.promisor" >> "$S/markers"; }; done
$G prune-packed

# V: after-proofs with every transport refused
git $NOF -C "$R" for-each-ref --format='%(objectname) %(refname)' | cmp -s - "$S/refs.before" || restore "refs differ"
git $NOF -C "$R" stash list --format='%H %gs' | cmp -s - "$S/stash.before" || restore "stash differs"
git $NOF -C "$R" status --porcelain=v2 --untracked-files=all | cmp -s - "$S/status.before" || restore "git status differs"
tree_sum | cmp -s - "$S/tree.before" || restore "worktree checksum differs"
git $NOF -C "$R" fsck --connectivity-only --no-progress >/dev/null 2>&1 || restore "fsck failed"
git $NOF -C "$R" cat-file --batch-check < "$S/keep.lst" | grep -q ' missing$' && restore "a kept object is missing"
for i in "$S"/held/*.idx; do git show-index < "$i"; done | awk '{print $2}' | sort > "$S/held.lst"
[ -z "$(comm -23 "$S/held.lst" "$S/drop.lst" | head -1)" ] || restore "the holding pack holds an object outside the proven drop set"
AS=$(du -sk "$gd/objects" | cut -f1)
NH=$(grep -c . "$S/held.lst")
rm -rf "$S"   # the drop: only after every proof above
echo "PARTIAL $R: dropped $NH blob(s), all reachable from $P's advertised tips"
echo "PARTIAL $R: converted — objects ${BS} -> ${AS} KiB; refs, stash, status, worktree checksum equal; fsck clean"
