#!/usr/bin/env bash
# disk-janitor policy tester (#811): runs one dry-run pass against a stub docker
# and asserts exactly which objects the policy selects. Nothing real is touched.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/state"
cat > "$T/bin/docker" <<'STUB'
case "$1 $2" in
"ps -aq") [ -z "$3" ] && echo c1;;
"inspect --format") echo sha256:aaa;;
"image ls") printf 'sha256:aaa\trepo/a\tlatest\nsha256:bbb\trepo/a\told1\nsha256:ccc\trepo/a\told2\nsha256:ddd\t<none>\t<none>\nsha256:eee\trepo/b\tnew\nsha256:fff\trepo/c\t<none>\n';;
"image inspect") case "$5" in *aaa) echo 2026-10-01T00:00:00.1Z;; *bbb) echo 2026-09-01T00:00:00Z;; *ccc) echo 2026-08-01T00:00:00Z;; *ddd) echo 2026-08-01T00:00:00Z;; *eee) echo 2026-10-03T00:00:00Z;; *fff) echo 2026-08-01T00:00:00Z;; esac;;
"volume ls") echo $(printf 'f%.0s' {1..64}); echo named_data;;
"volume inspect") if [ "$3" = "{{json .Labels}}" ]; then echo null; else echo "2026-09-01T00:00:00Z"; fi;;
"ps --format") echo nothing;;
"rmi "*) case "$2" in *:\<none\>) echo "Error: invalid reference format" >&2; exit 1;; esac; exit 0;;
"builder prune") exit 0;;
"image prune") echo "$*" >> "$PRUNE_LOG"; echo "Total reclaimed space: 0B";;
"ps -aq"*) ;;
esac
STUB
chmod +x "$T/bin/docker"
# Gradle fixture: one stale and one fresh transform entry, one stale downloaded artifact.
G="$T/gradle"; mkdir -p "$G/caches/transforms-4/stale" "$G/caches/transforms-4/fresh" "$G/caches/modules-2/files-2.1/g/a/1.0/h"
touch "$G/caches/transforms-4/fresh/f" "$G/caches/transforms-4/stale/f" "$G/caches/modules-2/files-2.1/g/a/1.0/h/a.jar"
touch -d '90 days ago' "$G/caches/transforms-4/stale/f" "$G/caches/modules-2/files-2.1/g/a/1.0/h/a.jar"
# Staging fixture: one 3-day-old orphan, one live (fresh) staging dir.
S="$T/hostcache"; mkdir -p "$S/cgc-db-staging.OLD" "$S/cgc-db-staging.NEW"
touch "$S/cgc-db-staging.NEW/f"; touch -d '3 days ago' "$S/cgc-db-staging.OLD" "$S/cgc-db-staging.OLD"/. 
# #2096 P3 retention fixture: an old and a fresh log in the declared dir, an old file beside it (never touched).
V="$T/vol"; mkdir -p "$V/dagu/dag-runs/old-run" "$V/dagu/data"
touch "$V/dagu/dag-runs/old-run/log" "$V/dagu/dag-runs/fresh.log" "$V/dagu/data/old.db"
touch -d '45 days ago' "$V/dagu/dag-runs/old-run/log" "$V/dagu/data/old.db"
export PRUNE_LOG="$T/prunes"; : > "$PRUNE_LOG"
RET="dagu:dag-runs:30 dagu:/etc:30 dagu:../x:30 dagu:data:0 dagu:.:30 nothere:logs:30"
run() { VOLUME_ROOT="$V" VOLUME_RETENTION="$RET" STAGING_PARENT="$S" NPM_CACHE_HOMES="$T/nonpm" GIT_GC_ROOTS="$T/nogit" PATH="$T/bin:$PATH" HOST_ROOT=/ STATE_DIR="$T/state" RUN_ONCE=true NTFY_URL= ALERT_FREE_GB=0 \
  GRADLE_HOME_PATH="$G" LANCE_HOMES="$T/nolance" DISPATCH_CONTAINERS=none:claude "$@" bash "$HERE/../code/entrypoint.sh"; }
OUT=$(MODE=dry-run run env)
echo "$OUT"
fail() { echo "FAIL: $*"; exit 1; }
grep -q 'would rmi sha256:ddd' <<<"$OUT"   || fail "old dangling image not selected"
grep -q 'would rmi repo/a:old2' <<<"$OUT"  || fail "third-newest unused image not selected"
# #1994: a superseded image of a named repository (`repo/c  <none>`) is removed by ID; "repo/c:<none>" is no reference
grep -q 'would rmi sha256:fff' <<<"$OUT"   || fail "untagged image of a named repo not selected by ID"
! grep -q 'repo/c:<none>' <<<"$OUT"        || fail "untagged image addressed as repo:<none> (docker rmi refuses it)"
! grep -q 'rmi sha256:aaa\|repo/a:latest' <<<"$OUT" || fail "in-use image selected"
! grep -q 'repo/a:old1' <<<"$OUT"          || fail "keep-K image selected"
! grep -q 'repo/b:new' <<<"$OUT"           || fail "young image selected"
grep -q 'would remove anonymous volume ffffffffffff' <<<"$OUT" || fail "old anonymous volume not selected"
! grep -q 'named_data' <<<"$OUT"           || fail "named volume selected"
! grep -qE '\] +(rmi|removed) ' <<<"$OUT"  || fail "dry-run deleted something"
grep -q '"mode":"dry-run"' "$T/state/metrics.json" || fail "metrics not written"
grep -q 'would remove caches/transforms-4/stale' <<<"$OUT" || fail "stale gradle entry not selected"
! grep -q 'caches/transforms-4/fresh' <<<"$OUT"   || fail "fresh gradle entry selected"
[ -e "$G/caches/transforms-4/stale/f" ]    || fail "dry-run removed gradle data"
[ -e "$V/dagu/dag-runs/old-run/log" ]     || fail "dry-run removed a retained file"
! grep -qx 'image prune.*' "$PRUNE_LOG"   || fail "dry-run ran image prune -a"
grep -q 'would remove staging orphan cgc-db-staging.OLD' <<<"$OUT" || fail "old staging orphan not selected"
! grep -q 'cgc-db-staging.NEW' <<<"$OUT" || fail "live staging dir selected"
# aggressive + enforce: same keep rules, deletion actually happens (stub docker rmi succeeds)
OUT2=$(MODE=enforce run env AGGRESSIVE=1)
echo "$OUT2" | grep -q 'aggressive=1'        || fail "aggressive flag not honoured"
grep -q 'rmi sha256:ddd' <<<"$OUT2"        || fail "aggressive: dangling image not removed"
grep -q '\] *rmi sha256:fff' <<<"$OUT2" || fail "enforce: untagged image of a named repo not removed"
! grep -q 'repo/a:old1\|repo/b:new\|rmi sha256:aaa' <<<"$OUT2" || fail "aggressive: previous/in-use image removed"
[ ! -e "$G/caches/transforms-4/stale" ]    || fail "enforce: stale gradle entry kept"
[ -e "$G/caches/transforms-4/fresh/f" ]    || fail "enforce: fresh gradle entry removed"
[ ! -e "$S/cgc-db-staging.OLD" ] && [ -e "$S/cgc-db-staging.NEW/f" ] || fail "enforce: staging sweep wrong"
# #2096 P3: image prune -a past 336h and per-volume retention
grep -q 'would run: docker image prune -a -f --filter until=336h' <<<"$OUT" || fail "dry-run: image prune -a not announced"
grep -q 'would remove 1 file(s) (0 MB) older than 30d in dagu/dag-runs' <<<"$OUT" || fail "dry-run: retention candidate count wrong"
for bad in "dagu:/etc:30" "dagu:../x:30" "dagu:data:0" "dagu:.:30"; do grep -qF "SKIP retention '$bad'" <<<"$OUT" || fail "bad retention entry $bad not refused"; done
grep -q 'SKIP retention nothere/logs: not mounted' <<<"$OUT" || fail "unmounted volume not skipped"
grep -q '"retained_files":1' "$T/state/metrics.json" || fail "metrics lack retained_files"
grep -qx 'image prune -a -f --filter until=336h' "$PRUNE_LOG" || fail "enforce: image prune -a not run"
[ ! -e "$V/dagu/dag-runs/old-run" ] || fail "enforce: old log (and its emptied dir) kept"
[ -e "$V/dagu/dag-runs/fresh.log" ] || fail "enforce: fresh log removed"
[ -e "$V/dagu/data/old.db" ] || fail "enforce: a file outside the declared dir was touched"
[ -d "$V/dagu/dag-runs" ] || fail "enforce: the declared dir itself was removed"
OUT3=$(MODE=enforce run env IMAGE_PRUNE_ALL_UNTIL_HOURS=0); : > "$PRUNE_LOG"
grep -q 'SKIP: IMAGE_PRUNE_ALL_UNTIL_HOURS=0' <<<"$OUT3" || fail "IMAGE_PRUNE_ALL_UNTIL_HOURS=0 does not switch it off"
# #2483 cache volumes: emptied only by an aggressive pass that is still short of space
mkdir -p "$V/hc/sub"; touch "$V/hc/sub/f" "$V/dagu/data/old.db"
run env MODE=enforce AGGRESSIVE=1 CACHE_VOLUMES=hc ALERT_FREE_GB=0 >/dev/null
[ -e "$V/hc/sub/f" ] || fail "cache volume emptied with enough free space"
run env MODE=enforce AGGRESSIVE=0 CACHE_VOLUMES=hc ALERT_FREE_GB=999999 >/dev/null
[ -e "$V/hc/sub/f" ] || fail "cache volume emptied by a normal pass"
OUT4=$(run env MODE=dry-run AGGRESSIVE=1 CACHE_VOLUMES=hc ALERT_FREE_GB=999999)
grep -q 'would empty cache volume hc' <<<"$OUT4" && [ -e "$V/hc/sub/f" ] || fail "dry-run: cache volume not announced or emptied"
run env MODE=enforce AGGRESSIVE=1 CACHE_VOLUMES=hc ALERT_FREE_GB=999999 >/dev/null
[ -d "$V/hc" ] && [ ! -e "$V/hc/sub" ] || fail "cache volume not emptied as the last resort"
[ -e "$V/dagu/data/old.db" ] || fail "cache pruning touched another volume"
# declared, not hand-set: compose.nix renders build.json#volume_retention and mounts each volume
grep -q 'map (r: "${r.volume}:${r.path}:${toString r.max_age_days}") retention' "$HERE/../compose.nix" || fail "compose.nix does not render volume_retention"
grep -q '++ map (v: "${v}:/vol/${v}") (retentionVols ++ cacheVols)' "$HERE/../compose.nix" || fail "compose.nix does not mount the retention volumes"
python3 -I - "$HERE/../../build.json" <<'PY' || fail "build.json volume_retention invalid"
import json, sys
r = json.load(open(sys.argv[1])).get("volume_retention", [])
assert r, "nothing declared"
for e in r:
    assert e["volume"] and "/" not in e["volume"], e
    assert e["path"] and not e["path"].startswith("/") and ".." not in e["path"] and e["path"] != ".", e
    assert isinstance(e["max_age_days"], int) and e["max_age_days"] >= 7, e
    assert e.get("class") in ("log", "cache", "index"), e
PY
M="$T/mutant"; mkdir -p "$M"
# #1994 step 13: a stale index goes whole, a fresh one (one recent file) stays, bad entries are refused
X="$T/idx"; mkdir -p "$X/stale/data/f.lance" "$X/fresh/data" "$X/fresh/old"; echo s > "$X/stale/data/f.lance/x"; echo f > "$X/fresh/data/new"; echo o > "$X/fresh/old/o"; echo r > "$X/rootfile"
touch -d '90 days ago' "$X/stale/data/f.lance/x" "$X/stale/data/f.lance" "$X/stale/data" "$X/stale" "$X/fresh/old/o" "$X/rootfile"
runx() { STALE_INDEX_ROOTS="$1" VOLUME_ROOT="$V" VOLUME_RETENTION= STAGING_PARENT="$S" NPM_CACHE_HOMES="$T/nonpm" GIT_GC_ROOTS="$T/nogit" PATH="$T/bin:$PATH" HOST_ROOT=/ STATE_DIR="$T/state" RUN_ONCE=true NTFY_URL= ALERT_FREE_GB=0 \
  GRADLE_HOME_PATH="$G" LANCE_HOMES="$T/nolance" DISPATCH_CONTAINERS=none:claude MODE="$2" bash "${3:-$HERE/../code/entrypoint.sh}"; }
OUTX=$(runx "$X:60 rel/dir:60 $X:7 $X:0 $X/../x:60 $T/none:60" dry-run)
grep -q 'would remove stale index stale (' <<<"$OUTX" || fail "stale index not selected"
! grep -q 'stale index fresh' <<<"$OUTX" || fail "index with a recent file selected"
for bad in "rel/dir:60" "$X:7" "$X:0" "$X/../x:60"; do grep -qF "SKIP stale-index '$bad'" <<<"$OUTX" || fail "bad stale-index entry $bad not refused"; done
grep -q "SKIP stale-index $T/none: not mounted" <<<"$OUTX" || fail "unmounted stale-index root not skipped"
[ -d "$X/stale" ] || fail "dry-run removed a stale index"
grep -q '"stale_indexes":1' "$T/state/metrics.json" || fail "metrics lack stale_indexes"
OUTX2=$(runx "$X:60" enforce)
grep -q 'removed stale index stale (' <<<"$OUTX2" || fail "enforce: stale index not removed"
[ ! -e "$X/stale" ] && [ -f "$X/fresh/data/new" ] && [ -f "$X/fresh/old/o" ] && [ -f "$X/rootfile" ] || fail "enforce: wrong files removed (partial index or root touched)"
# mutant: judging the subdir's own mtime instead of everything inside it must go RED (fresh has an old dir entry)
mkdir -p "$X/stale" "$M/code2"; echo s > "$X/stale/x"; touch -d '90 days ago' "$X/stale/x" "$X/stale"; touch -d '90 days ago' "$X/fresh"
sed 's/find "\$sub" -xdev -mtime -"\$days" -print -quit/find "$sub" -maxdepth 0 -mtime -"$days" -print -quit/' "$HERE/../code/entrypoint.sh" > "$M/code2/entrypoint.sh"
! cmp -s "$M/code2/entrypoint.sh" "$HERE/../code/entrypoint.sh" || fail "stale-index mutation not applied"
OUTXM=$(runx "$X:60" dry-run "$M/code2/entrypoint.sh")
grep -q 'would remove stale index fresh' <<<"$OUTXM" || fail "mutant (dir mtime only) not caught"
OUTX3=$(runx "$X:60" dry-run); ! grep -q 'stale index fresh' <<<"$OUTX3" || fail "fresh index (old dir mtime, recent file) selected"
grep -q 'STALE_INDEX_ROOTS *= "\\${STALE_INDEX_ROOTS:-/vol/host-octocode:60}"' "$HERE/../compose.nix" || fail "compose.nix does not declare the octocode index root"
grep -q '"/home/ubuntu/.local/share/octocode:/vol/host-octocode"' "$HERE/../compose.nix" || fail "compose.nix does not mount the octocode index root"
# #1994 mutation: the pre-fix reference rule must go RED here (the stub refuses repo:<none> like docker does)
M="$T/mutant"; mkdir -p "$M/code"
sed 's/{ \[ "\$repo" = "<none>" \] || \[ "\$tag" = "<none>" \]; } \&\& ref="\$id"/[ "$repo" = "<none>" ] \&\& ref="$id"/' "$HERE/../code/entrypoint.sh" > "$M/code/entrypoint.sh"
! cmp -s "$M/code/entrypoint.sh" "$HERE/../code/entrypoint.sh" || fail "mutation not applied"
OUTM=$(VOLUME_ROOT="$V" VOLUME_RETENTION= STAGING_PARENT="$S" NPM_CACHE_HOMES="$T/nonpm" GIT_GC_ROOTS="$T/nogit" PATH="$T/bin:$PATH" HOST_ROOT=/ STATE_DIR="$T/state" RUN_ONCE=true NTFY_URL= ALERT_FREE_GB=0 \
  GRADLE_HOME_PATH="$G" LANCE_HOMES="$T/nolance" DISPATCH_CONTAINERS=none:claude MODE=enforce bash "$M/code/entrypoint.sh")
grep -q 'KEPT repo/c:<none> — rmi refused' <<<"$OUTM" || fail "mutant (repo:<none> reference) not caught"
echo "PASS disk-janitor dry-run policy"
