#!/usr/bin/env bash
# courier-decide.sh — what the containers-push courier (.github/workflows/dispatch-cloud-infra.yml)
# does with one event. Pure decision: reads git, prints key=value lines, dispatches nothing.
#
#   usage: courier-decide.sh <event> <before> <after> [repo-dir]
#          courier-decide.sh consumers <from> <to> [repo-dir]   only the _shared consumers of <from>..<to> (#2217)
#   env:   WATERMARK      last commit whose range was announced (refs/courier/announced); widens <before> to it
#          RENDERED       services render-dist just rendered, RENDERED_FROM the commit it rendered them from
#          RENDER_FAILED  true when render-dist could not finish; or (#2412) the space-separated services that did
#                         not render while the others did (false/empty = all rendered)
#   prints: action=ship|render|ship+render|skip services=<to render>  defer=<to leave out of Ship>
#           before=<sha>  after=<sha>  mark=<new watermark, empty = keep>
#
# Why: Ship's build refuses a commit whose committed <svc>/dist/ differs from a fresh render of the
# service (step_verify_committed_dist). A push that changes a service's render inputs (anything in the
# service directory except dist/, e.g. src/ or build.json) is followed by a render-dist commit, so
# dispatching Ship at the pushed sha is red by construction (2026-11-18: stalwart, mail-puller, dagu,
# maddy). Such a push is handed to render-dist instead (action=render); render-dist re-enters the
# courier by workflow_dispatch at the commit whose dist matches src, and that event ships.
#
#   workflow_dispatch          -> ship <before>..<after>  (render-dist hand-back; after = render commit
#                                                           or the source commit when dist was fresh)
#   ... hand-back, but <after> also holds render inputs that arrived after RENDERED_FROM, or that this
#       render did not cover (#2236: the render commit sits on top of a newer, unrendered push)
#                              -> those services are DEFERRED (Ship leaves them out) and rendered again;
#                                 the rest ships now. Nothing left to ship -> render only.
#   push without render inputs while the range since the watermark has some (#2236: a dist-only or docs
#       push while a render is in flight)  -> ship with them deferred, and render them
#   A queued courier or render run that GitHub drops (only one run stays pending per concurrency group)
#       is recovered by the next one: its range starts at the watermark, not at its own push.
#   push, no render inputs     -> ship <before>..<after>  (dist-only, _shared/, docs, ... — as before)
#   push, render inputs of S   -> render S                (no Ship dispatch from this event)
#   push, S has nothing to render (no dist/, no src/flake.nix) -> not a render input (#1978)
#   push, a <svc>/build.json changed -> the fleet-derived services render too (#2178): a service whose
#                                  src symlinks to 1_cloud-configs/dist/build-caddy*.json renders from
#                                  EVERY service's declaration, so its dist drifts on any build.json change
#                                  (code-server protocol -> caddy routes: Build red on caddy, Ships 50261529899 ...)
#   push, a _shared/ path X changed -> every service that consumes X renders too (#2217): its src/*.nix or build.sh
#                                  names _shared/X (or a directory holding it), or a src symlink points at it, or it
#                                  consumes a _shared file that (transitively, by _shared/... or a ./ ../ relative
#                                  path) refers to X. A _shared change used to ship at once while the consumers' dist
#                                  still held the old render (agents-api copies _shared/jev-gate: Ship 51251686427).
#                                  A _shared path nothing consumes ships as before.
#   hand-back with render_failed (a red render, nothing committed) -> ship with every owed service DEFERRED and the
#                                  watermark kept, so the next run renders the skipped change again (#2217)
#   hand-back naming failed services (#2412) -> ship with those deferred (plus anything changed since RENDERED_FROM,
#                                  which is rendered again), watermark kept; the failed ones are not re-rendered here
#   push of tooling paths only  -> skip                    (nothing to deploy; watermark kept)
#   push, range not diffable   -> ship                    (new branch / purged before: old behaviour)
set -euo pipefail

event=${1:?event}; before=${2:-}; after=${3:?after}; repo=${4:-.}

emit() { # action services defer mark
  printf 'action=%s\nservices=%s\ndefer=%s\nbefore=%s\nafter=%s\nmark=%s\n' "$1" "$2" "$3" "$before" "$after" "$4"; }
commit() { git -C "$repo" cat-file -e "${1}^{commit}" 2>/dev/null; }

case "$before" in ''|*[!0]*) ;; *) [ "$event" = consumers ] && exit 0; emit ship "" "" "$after"; exit 0;; esac   # all-zero before: branch creation
if ! commit "$before" || ! commit "$after"; then [ "$event" = consumers ] && exit 0; emit ship "" "" "$after"; exit 0; fi

# #2217 the services that consume a _shared/ path changed in <from>..<to>, one per line (unfiltered service dirs).
# A reference is a _shared/<path> string in a consumer file, a ./ or ../ path in a _shared file resolved against its
# directory, or a src symlink target; a reference to a directory covers everything under it. The changed set grows
# through the _shared files that refer to it until nothing new is added, then the service consumers are read off it.
shared_consumers() {
  local from=$1 to=$2 changed
  changed=$(git -C "$repo" diff --no-renames --name-only "$from" "$to" -- _shared/)
  [ -n "$changed" ] || return 0
  {
    printf '%s\n' "$changed" | sed 's/^/C\t/'
    # literal _shared/<path> in the files that drive a render (src nix, build.sh) and in _shared itself
    git -C "$repo" grep -I -o -E '_shared/[A-Za-z0-9_.@+/-]+' "$to" -- '*/src/*.nix' '*/build.sh' '_shared/' 2>/dev/null |
      sed -E "s|^$to:||; s|^([^:]+):.*(_shared/[A-Za-z0-9_.@+/-]+)\$|R\t\1\t\2|" || true
    # ./x and ../x inside _shared files, resolved by awk below
    git -C "$repo" grep -I -o -E '(^|[^A-Za-z0-9_.-])\.\.?/[A-Za-z0-9_.@+/-]+' "$to" -- '_shared/' 2>/dev/null |
      sed -E "s|^$to:||; s|^([^:]+):[^.]*(\.\.?/.*)\$|L\t\1\t\2|" || true
    # src symlinks (relative targets, resolved below)
    git -C "$repo" ls-tree -r "$to" 2>/dev/null | awk '$1=="120000" && $4 ~ /^[^\/]+\/src\//{print $3" "$4}' |
      git -C "$repo" cat-file --batch='%(objectname) %(rest)' 2>/dev/null |
      awk 'NR % 2 == 1 { path = substr($0, index($0, " ") + 1); next } { print "L\t" path "\t" $0 }' || true   # a link blob has no newline
  } | awk -F'\t' '
    function norm(dir, rel,   n, i, parts, out, k) {
      n = split(dir "/" rel, parts, "/"); k = 0
      for (i = 1; i <= n; i++) {
        if (parts[i] == "" || parts[i] == ".") continue
        if (parts[i] == "..") { if (k > 0) k--; continue }
        out[++k] = parts[i]
      }
      rel = ""; for (i = 1; i <= k; i++) rel = rel (i > 1 ? "/" : "") out[i]
      return rel
    }
    function covers(r, c) { return c == r || index(c, r "/") == 1 }
    # a tester or a doc is never a render input: it neither seeds nor carries an edge (a test dir ref, a JSON naming
    # its tester and the tester reading oom-priority.json once chained courier-decide.test.sh to engine.nix: 114 services)
    function inert(p) { return p ~ /(^|\/)tests?(\/|$)/ || p ~ /(^|\/)test-[^\/]*$/ || p ~ /[._]test\.[^\/]*$/ || p ~ /\.md$/ }
    $1 == "C" { if (!inert($2)) aff[$2] = 1; next }
    { f = $2; r = $3
      if ($1 == "L") { d = f; sub(/\/[^\/]*$/, "", d); r = norm(d, r) }
      sub(/[.\/]+$/, "", r)
      if (r !~ /^_shared\// || r == f || inert(f) || inert(r)) next
      ref[++nref] = f; to[nref] = r }
    END {
      do { grew = 0
        for (i = 1; i <= nref; i++) {
          if (ref[i] !~ /^_shared\// || (ref[i] in aff)) continue
          for (c in aff) if (covers(to[i], c)) { aff[ref[i]] = 1; grew = 1; break }
        }
      } while (grew)
      for (i = 1; i <= nref; i++) {
        if (ref[i] ~ /^_shared\//) continue
        top = ref[i]; sub(/\/.*/, "", top)
        if (top in seen) continue
        for (c in aff) if (covers(to[i], c)) { seen[top] = 1; print top; break }
      }
    }'
}

# A service directory render-dist can render at <to>: build.json and build.sh, and something to render.
renderable() {
  local to=$1 top=$2
  git -C "$repo" cat-file -e "$to:$top/build.json" 2>/dev/null || return 1
  git -C "$repo" cat-file -e "$to:$top/build.sh" 2>/dev/null || return 1
  # nothing to render: no committed dist/ and no src/flake.nix (a Docker-only service such as infra-obs_reports, #1978);
  # render-dist would fail on it (no flake) and the push would never ship, so it ships from the push as before
  git -C "$repo" cat-file -e "$to:$top/dist" 2>/dev/null || git -C "$repo" cat-file -e "$to:$top/src/flake.nix" 2>/dev/null || return 1
}

# The services whose render inputs changed in <from>..<to>, one line, space-separated.
render_inputs() {
  local from=$1 to=$2 services="" p top rest mode sha path _
  services=""
  while IFS= read -r p; do
    case "$p" in */*) ;; *) continue;; esac
    top=${p%%/*}; rest=${p#*/}
    case "$rest" in dist/*) continue;; esac
    printf '%s' "$top" | grep -Eq '^[a-z0-9][a-z0-9_-]{1,80}$' || continue
    renderable "$to" "$top" || continue
    case " $services " in *" $top "*) ;; *) services="${services:+$services }$top";; esac
  done < <(git -C "$repo" diff --no-renames --name-only "$from" "$to"; shared_consumers "$from" "$to" | sed 's|$|/src/_shared-consumer|')

  # Fleet-derived services: a symlink under <svc>/src pointing at 1_cloud-configs/dist/build-caddy*.json (the Caddy
  # routes generated from every service's build.json; the other dist links are per-service slices). Any build.json change re-renders them too.
  if git -C "$repo" diff --no-renames --name-only "$from" "$to" | grep -Eq '^[^/]+/build\.json$'; then
    while read -r mode _ sha path; do
      [ "$mode" = 120000 ] || continue
      case "$path" in */src/*) ;; *) continue;; esac
      git -C "$repo" cat-file -p "$sha" | grep -Eq '1_cloud-configs/dist/build-caddy[a-z0-9-]*\.json' || continue
      top=${path%%/*}
      case "$top" in infra-sec_caddy*) ;; *) continue;; esac   # the services that render a Caddyfile (the others only read a route slice)
      git -C "$repo" cat-file -e "$to:$top/build.sh" 2>/dev/null || continue
      git -C "$repo" cat-file -e "$to:$top/dist" 2>/dev/null || continue
      case " $services " in *" $top "*) ;; *) services="${services:+$services }$top";; esac
    done < <(git -C "$repo" ls-tree -r "$to")
  fi
  printf '%s' "$services"
}
minus() { local w out=""; for w in $1; do case " $2 " in *" $w "*) ;; *) out="${out:+$out }$w";; esac; done; printf '%s' "$out"; }

# `consumers <from> <to>`: only the services that render a _shared path changed in <from>..<to>, one line, space-separated
# (cloudy-t-infra's cloud-ship-detect-unrendered.sh asks this for a manual Ship, #2217: one closure, no second copy).
if [ "$event" = consumers ]; then
  out=""
  while IFS= read -r top; do
    [ -n "$top" ] || continue
    printf '%s' "$top" | grep -Eq '^[a-z0-9][a-z0-9_-]{1,80}$' || continue
    renderable "$after" "$top" || continue
    out="${out:+$out }$top"
  done < <(shared_consumers "$before" "$after")
  printf '%s' "$out"; exit 0
fi

pushed_before=$before
if [ -n "${WATERMARK:-}" ] && commit "$WATERMARK" && git -C "$repo" merge-base --is-ancestor "$WATERMARK" "$before"; then before=$WATERMARK; fi

# A range that only touches repo tooling (the claude mirrors, workflows, this courier and its testers) holds nothing to
# deploy: a Ship for it ends "verdict=empty", which Ship fails on (run 51303926923, the ba978586 mirror commit).
tooling_only() {
  local paths
  paths=$(git -C "$repo" diff --no-renames --name-only "$1" "$2") || return 1
  [ -n "$paths" ] && ! printf '%s\n' "$paths" | grep -qvE '^(\.claude/|_dotfiles/|\.github/|\.githooks/|_shared/test/|_shared/courier-decide\.sh$)'
}

if [ "$event" = "push" ] && tooling_only "$before" "$after"; then emit skip "" "" ""; exit 0; fi

if [ "$event" = "push" ]; then
  need=$(render_inputs "$before" "$after")
  if [ -z "$need" ]; then emit ship "" "" "$after"
  elif [ -n "$(render_inputs "$pushed_before" "$after")" ]; then emit render "$need" "" ""
  else emit ship+render "$need" "$need" ""; fi
  exit 0
fi

# A render that failed (any chunk, so nothing was committed): ship the rest of the range, DEFER every service whose
# render is still owed, and keep the watermark at the last fully rendered commit, so the next courier run widens its
# range back to it and renders the skipped change again (#2217: 78e645c7's failed render moved the watermark past it and
# the #2214 change stayed unrendered until a hand dispatch). Nothing owed -> ship and move on as before.
# Partial render (#2412): the render commit holds every service but the named ones.
case "${RENDER_FAILED:-}" in
  ''|true|false) ;;
  *)
    late=""; if [ -n "${RENDERED_FROM:-}" ] && commit "$RENDERED_FROM"; then late=$(render_inputs "$RENDERED_FROM" "$after"); fi
    defer="$(minus "$(render_inputs "$before" "$after")" "${RENDERED:-}")"
    defer="${defer:+$defer }$(minus "$RENDER_FAILED" "$defer")"; defer=${defer% }
    defer="${defer:+$defer }$(minus "$late" "$defer")"; defer=${defer% }
    if [ -n "$late" ]; then emit ship+render "$late" "$defer" ""; else emit ship "" "$defer" ""; fi
    exit 0;;
esac

if [ "${RENDER_FAILED:-}" = "true" ] && [ -n "${RENDERED:-}" ]; then
  need=$(render_inputs "$before" "$after")
  if [ -z "$need" ]; then emit ship "" "" "$after"; else emit ship "" "$need" ""; fi
  exit 0
fi
# A courier dispatched by hand: ship <after> as told (Ship's drift guard decides).
if [ "${RENDER_FAILED:-}" = "true" ] || [ -z "${RENDERED_FROM:-}" ] || ! commit "${RENDERED_FROM:-}"; then emit ship "" "" "$after"; exit 0; fi

need=$(render_inputs "$before" "$after")
late=$(render_inputs "$RENDERED_FROM" "$after")
stale=$(minus "$need" "${RENDERED:-}")
stale="${stale:+$stale }$(minus "$late" "$stale")"
stale=${stale% }
if [ -z "$stale" ]; then emit ship "" "" "$after"; exit 0; fi
need="$need${need:+ }$(minus "$late" "$need")"; need=${need% }
if [ -z "$(minus "$need" "$stale")" ]; then emit render "$need" "" ""; exit 0; fi
# Everything up to RENDERED_FROM was rendered: what is left out now changed after it, so it is safe to move there.
mark=""
[ -z "$(minus "$(render_inputs "$before" "$RENDERED_FROM")" "${RENDERED:-}")" ] && mark=$RENDERED_FROM
emit ship+render "$need" "$stale" "$mark"
