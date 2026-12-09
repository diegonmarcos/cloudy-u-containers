#!/usr/bin/env bash
# #2063: a container taken out of a build.json containers{} stops being emitted by the cloud-infra derive
# step (1_cloud-configs/dist/build-<container_name>.json). Every committed src/build-<name>.json symlink
# into that dist then dangles, and cloud-infra's Ship detect guard (test_flake_build_json_in_dist.sh)
# fails EVERY containers-push Ship. a042c727 did exactly that (16 links to postlite-npm/ntfy/vaultwarden,
# Ships 48275817363 and 48276280198), and nothing on this repo's side noticed before the push.
# This guard runs on the push itself: container names declared in the BASE commit's build.json files and
# no longer declared now are "removed"; a symlink src/build-<removed>.json into 1_cloud-configs/dist is a
# failure. (Links to non-container dist files are out of scope: only a removal can strand them here.)
# Usage: bash _shared/test/build-json-links-follow-containers.sh [base-ref]   (default HEAD~1)
#        bash _shared/test/build-json-links-follow-containers.sh --self-test
set -euo pipefail

declared_at() { # declared_at <ref|WORKTREE> : container names from every top-level */build.json
  local ref="$1"
  if [ "$ref" = WORKTREE ]; then
    for b in */build.json; do cat "$b" 2>/dev/null; echo; done
  else
    git ls-tree --name-only "$ref" -- $(git ls-tree -d --name-only "$ref" | sed 's#$#/build.json#') 2>/dev/null \
      | while read -r b; do git show "$ref:$b" 2>/dev/null; echo; done
  fi | python3 -c '
import sys, json
dec = json.JSONDecoder(); s = sys.stdin.read(); i = 0; out = set()
while i < len(s):
    while i < len(s) and s[i].isspace(): i += 1
    if i >= len(s): break
    try: d, i = dec.raw_decode(s, i)
    except ValueError:
        nxt = s.find("\n{", i); i = len(s) if nxt < 0 else nxt + 1; continue
    c = d.get("containers") or {} if isinstance(d, dict) else {}
    for v in (c.values() if isinstance(c, dict) else c):
        if isinstance(v, dict) and v.get("container_name"): out.add(v["container_name"])
print("\n".join(sorted(out)))'
}

check() { # check <base-ref> : prints failures, returns their count
  local base="$1" bad=0
  git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "  skip: base $base unknown (first push / shallow)"; return 0; }
  comm -23 <(declared_at "$base") <(declared_at WORKTREE) > "$TMPD/removed"
  [ -s "$TMPD/removed" ] || { echo "  ok   no container removed since $base"; return 0; }
  echo "  removed since $base: $(tr '\n' ' ' < "$TMPD/removed")"
  while IFS= read -r l; do
    t="$(readlink "$l")"
    case "$t" in *1_cloud-configs/dist/build-*.json) ;; *) continue ;; esac
    n="$(basename "$t" .json)"; n="${n#build-}"
    if grep -Fxq "$n" "$TMPD/removed"; then echo "  FAIL $l -> $t (container $n was removed; the derive no longer emits it)"; bad=$((bad+1)); fi
  done < <(git ls-files -s | awk '$1=="120000"{print $4}' | grep -E '/src/build-[^/]*\.json$' || true)
  [ "$bad" -eq 0 ] && echo "  ok   no symlink names a removed container"
  return "$bad"
}

TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT

if [ "${1:-}" = "--self-test" ]; then
  R="$TMPD/repo"; mkdir -p "$R/svc/src" "$R/other/src"; cd "$R"
  g() { git -c user.email=t@t -c user.name=t "$@"; }
  g init -q
  echo '{"containers":{"a":{"container_name":"keep-me"},"b":{"container_name":"drop-me"}}}' > svc/build.json
  echo '{"containers":{}}' > other/build.json
  ln -s ../../../1_cloud-configs/dist/build-drop-me.json other/src/build-drop-me.json
  ln -s ../../../1_cloud-configs/dist/build-keep-me.json other/src/build-keep-me.json
  g add -A; g commit -qm base
  echo '{"containers":{"a":{"container_name":"keep-me"}}}' > svc/build.json; g commit -qam remove
  if check HEAD~1 >/dev/null; then echo "FAIL self-test: a link to a removed container was NOT caught"; exit 1; fi
  echo "  ok   mutation caught: link to a removed container"
  g rm -q other/src/build-drop-me.json; g commit -qm fix
  check HEAD~2 >/dev/null || { echo "FAIL self-test: the fixed tree is still red"; exit 1; }
  echo "  ok   fixed tree is green"
  echo '{"containers":{"a":{"container_name":"keep-me"},"c":{"container_name":"renamed"}}}' > svc/build.json; g commit -qam rename-add
  check HEAD~1 >/dev/null || { echo "FAIL self-test: an added container turned the guard red"; exit 1; }
  echo "  ok   adding a container stays green"
  echo "PASS self-test"; exit 0
fi

cd "$(dirname "$0")/../.."
BASE="${1:-HEAD~1}"
if check "$BASE"; then echo "PASS"; else echo "FAIL: dangling-to-be build-*.json symlinks; remove them in the same commit as the container"; exit 1; fi
