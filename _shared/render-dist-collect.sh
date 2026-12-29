#!/usr/bin/env bash
# render-dist-collect.sh — render-dist's commit job (#2217, #2412): stage the dist/ of every service that rendered,
# and name every service that did not.
#
#   usage: render-dist-collect.sh <repo checkout at the rendered commit> <results dir> <expected chunks> <service>...
#   results dir: one sub-directory per chunk (the render job's artifact, render-dist-chunk.sh) holding
#                ok          the services that rendered, written LAST (so it only exists when the chunk ran to its end)
#                failed      <service><TAB><step><TAB><error line> per service that did not
#                dist.patch  `git diff --cached --binary` of the rendered services' dist/ (may be empty)
#   env:   FAILED_OUT  file that receives the failed lines of the whole run (empty file = every service rendered)
#   A chunk that never reported (no ok marker, job lost) fails ITS services; the other chunks are still staged.
#   exit 0 with the rendered services staged; exit 1 with NOTHING applied when the results cannot be trusted: a chunk
#   covers a service it was not given, a service twice, its patch touches a path outside the dist/ of a service it
#   rendered, a patch does not apply, or more chunks reported than were planned.
set -euo pipefail
repo=${1:?repo}; res=${2:?results dir}; want=${3:?expected chunks}; shift 3
all=" $* "
die() { echo "::error::render-dist: $* — nothing is committed" >&2; exit 1; }
[ -d "$res" ] || die "no chunk results"
n=0; covered=" "; failed=""; good=()
for d in "$res"/*/; do
  [ -d "$d" ] || continue
  n=$((n+1))
  if [ ! -f "$d/ok" ] || [ ! -f "$d/dist.patch" ]; then echo "::warning::render-dist: chunk $(basename "$d") did not finish" >&2; continue; fi
  mine=$(cat "$d/ok")
  bad=""; [ -f "$d/failed" ] && bad=$(cut -f1 "$d/failed")
  for s in $mine $bad; do
    case "$all" in *" $s "*) ;; *) die "chunk $(basename "$d") reports $s, which this run was not given";; esac
    case "$covered" in *" $s "*) die "$s is reported twice";; esac
    covered="$covered$s "
  done
  [ -f "$d/failed" ] && [ -s "$d/failed" ] && failed="$failed$(cat "$d/failed")"$'\n'
  if [ -s "$d/dist.patch" ]; then
    while IFS= read -r p; do
      ok=""; for s in $mine; do case "$p" in "$s/dist/"*) ok=1; break;; esac; done
      [ -n "$ok" ] || die "chunk $(basename "$d") changed $p, outside the dist/ of the services it rendered"
    done < <(git -C "$repo" apply --numstat -z "$d/dist.patch" | tr '\0' '\n' | awk -F'\t' 'NF>=3{print $3; next} NF==1 && $1!=""{print $1}')
    git -C "$repo" apply --check --index "$d/dist.patch" || die "chunk $(basename "$d") does not apply"
    good+=("$d/dist.patch")
  fi
done
[ "$n" -le "$want" ] || die "$n chunks reported, $want were planned"
for s in $*; do case "$covered" in *" $s "*) ;; *) failed="$failed$s"$'\t'"render"$'\t'"no result from its render job"$'\n'; covered="$covered$s ";; esac; done
for patch in "${good[@]+"${good[@]}"}"; do git -C "$repo" apply --index "$patch"; done
printf '%s' "$failed" > "${FAILED_OUT:-/dev/null}"
echo "staged: $(git -C "$repo" diff --cached --name-only | wc -l) path(s); $(printf '%s' "$failed" | grep -c . || true) service(s) failed"
