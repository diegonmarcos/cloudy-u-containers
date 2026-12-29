#!/usr/bin/env bash
# render-dist-chunk.sh — render one chunk's services, EACH ON ITS OWN (#2412): a service that fails (build, secret
# mounts, keep_committed, a change outside its dist/) is discarded whole and listed; the others are still rendered.
#
#   usage: render-dist-chunk.sh <repo checkout> <out dir> <service>...
#   env:   KEEP_COMMITTED (single-service runs only); secret mounts are always reinjected
#   out:   ok        services rendered (written last, so it only exists when the chunk ran to its end)
#          failed    one line per failed service: <service><TAB><step><TAB><error line>
#          dist.patch `git diff --cached --binary` of the rendered services' dist/
#   exit 0 when every service was processed (rendered or listed); non-zero only when the chunk itself broke.
set -euo pipefail
repo=$(cd "${1:?repo}" && pwd); out=${2:?out dir}; shift 2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"; out=$(cd "$out" && pwd)
: > "$out/failed"
done_ok=""
log=$(mktemp)

step_build()    { (cd "$repo/$1" && bash ./build.sh build); }
step_reinject() { bash "$here/render-dist-reinject-secret-mounts.sh" "$repo" "$1"; }
step_keep()     {
  local p
  for p in ${KEEP_COMMITTED:-}; do
    case "$p" in *..*|/*) echo "error: bad keep_committed path $p"; return 1;; esac
    git -C "$repo" checkout -q -- "$1/dist/$p" || return 1
    echo "kept committed: $1/dist/$p"
  done
}
# everything already rendered is staged, so what is unstaged or untracked here belongs to this service's render
step_stray() {
  local stray
  # the engine's own run log is not a render output
  stray=$( { git -C "$repo" diff --name-only; git -C "$repo" ls-files --others --exclude-standard; } | grep -vx "$1/build.log" | grep -v "^\"\{0,1\}$1/dist/" || true)
  [ -z "$stray" ] || { echo "error: the render changed paths outside $1/dist/: $(printf '%s' "$stray" | tr '\n' ' ')"; return 1; }
}
step_secrets()  { bash "$here/test/render-dist-secret-mounts-guard.sh" "$repo" "$1"; }

for svc in "$@"; do
  echo "::group::render $svc"
  # reinject on every run: a public render always drops the vault mounts, and a manual multi-service dispatch cannot pass
  # the reinject flag (run 52616476319). It only restores mounts the committed compose already has.
  steps="build reinject keep stray secrets"
  bad=""
  for s in $steps; do
    # a step runs in its own `set -e` shell: `if cmd` would switch errexit off inside it
    set +e; ( set -e; "step_$s" "$svc" ) > "$log" 2>&1; rc=$?; set -e
    cat "$log"
    [ "$rc" = 0 ] || { bad=$s; break; }
  done
  echo "::endgroup::"
  if [ -n "$bad" ]; then
    line=$( { grep -iE 'error|fail|STRIPPED' "$log" || cat "$log"; } | grep -v '^[[:space:]]*$' | tail -1 | tr '\t' ' ' | cut -c1-300 || true)
    printf '%s\t%s\t%s\n' "$svc" "$bad" "${line:-exit $rc}" >> "$out/failed"
    echo "::error::$svc: $bad failed: ${line:-exit $rc}"
    git -C "$repo" checkout -q -- . ; git -C "$repo" clean -qfd   # back to the index: nothing of this service stays
  else
    # its engine run log is not a render output and must not count as the NEXT service's stray path (run 52582932467)
    rm -f -- "${repo:?}/${svc:?}/build.log"
    git -C "$repo" add -A -- "$svc/dist"
    done_ok="${done_ok:+$done_ok }$svc"
  fi
done
git -C "$repo" diff --cached --binary --no-renames > "$out/dist.patch"
printf '%s' "$done_ok" > "$out/ok"
echo "chunk: rendered [${done_ok}], failed $(wc -l < "$out/failed" | tr -d ' ')"
