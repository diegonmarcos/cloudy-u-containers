#!/usr/bin/env bash
# render-dist-collect.sh — render-dist's commit job (#2217): stage the dist/ of every render chunk, or nothing at all.
#
#   usage: render-dist-collect.sh <repo checkout at the rendered commit> <results dir> <expected chunks> <service>...
#   results dir: one sub-directory per chunk (the render job's artifact) holding
#                ok          the chunk's services, written as the chunk job's LAST step (so it only exists on success)
#                dist.patch  `git diff --cached --binary` of that chunk's <svc>/dist (may be empty: dist was fresh)
#   exit 0 with the union staged; exit 1 with NOTHING applied when a chunk is missing, has no ok marker, covers a
#   service it was not given, leaves a service of the run uncovered, or its patch touches a path outside its <svc>/dist/.
set -euo pipefail
repo=${1:?repo}; res=${2:?results dir}; want=${3:?expected chunks}; shift 3
all=" $* "
die() { echo "::error::render-dist: $* — nothing is committed" >&2; exit 1; }
[ -d "$res" ] || die "no chunk results"
n=0; covered=" "
for d in "$res"/*/; do
  [ -d "$d" ] || continue
  n=$((n+1))
  [ -f "$d/ok" ] || die "chunk $(basename "$d") did not finish"
  [ -f "$d/dist.patch" ] || die "chunk $(basename "$d") has no dist.patch"
  mine=$(cat "$d/ok")
  for s in $mine; do
    case "$all" in *" $s "*) ;; *) die "chunk $(basename "$d") rendered $s, which this run was not given";; esac
    case "$covered" in *" $s "*) die "$s is in two chunks";; esac
    covered="$covered$s "
  done
  if [ -s "$d/dist.patch" ]; then
    while IFS= read -r p; do
      ok=""; for s in $mine; do case "$p" in "$s/dist/"*) ok=1; break;; esac; done
      [ -n "$ok" ] || die "chunk $(basename "$d") changed $p, outside its <service>/dist/"
    done < <(git -C "$repo" apply --numstat -z "$d/dist.patch" | tr '\0' '\n' | awk -F'\t' 'NF>=3{print $3; next} NF==1 && $1!=""{print $1}')
    git -C "$repo" apply --check --index "$d/dist.patch" || die "chunk $(basename "$d") does not apply"
  fi
done
[ "$n" = "$want" ] || die "$n of $want chunks reported"
for s in $*; do case "$covered" in *" $s "*) ;; *) die "$s was rendered by no chunk";; esac; done
for d in "$res"/*/; do
  if [ -s "$d/dist.patch" ]; then git -C "$repo" apply --index "$d/dist.patch"; fi
done
echo "all $want chunks rendered; staged: $(git -C "$repo" diff --cached --name-only | wc -l) path(s)"
