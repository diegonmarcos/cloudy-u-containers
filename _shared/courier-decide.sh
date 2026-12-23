#!/usr/bin/env bash
# courier-decide.sh — what the containers-push courier (.github/workflows/dispatch-cloud-infra.yml)
# does with one event. Pure decision: reads git, prints key=value lines, dispatches nothing.
#
#   usage: courier-decide.sh <event> <before> <after> [repo-dir]
#   env:   WATERMARK      last commit whose range was announced (refs/courier/announced); widens <before> to it
#          RENDERED       services render-dist just rendered, RENDERED_FROM the commit it rendered them from
#          RENDER_FAILED  true when render-dist could not finish
#   prints: action=ship|render|ship+render  services=<to render>  defer=<to leave out of Ship>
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
#   push, range not diffable   -> ship                    (new branch / purged before: old behaviour)
set -euo pipefail

event=${1:?event}; before=${2:-}; after=${3:?after}; repo=${4:-.}

emit() { # action services defer mark
  printf 'action=%s\nservices=%s\ndefer=%s\nbefore=%s\nafter=%s\nmark=%s\n' "$1" "$2" "$3" "$before" "$after" "$4"; }
commit() { git -C "$repo" cat-file -e "${1}^{commit}" 2>/dev/null; }

case "$before" in ''|*[!0]*) ;; *) emit ship "" "" "$after"; exit 0;; esac   # all-zero before: branch creation
if ! commit "$before" || ! commit "$after"; then emit ship "" "" "$after"; exit 0; fi

# The services whose render inputs changed in <from>..<to>, one line, space-separated.
render_inputs() {
  local from=$1 to=$2 services="" p top rest mode sha path _
  services=""
  while IFS= read -r p; do
    case "$p" in */*) ;; *) continue;; esac
    top=${p%%/*}; rest=${p#*/}
    case "$rest" in dist/*) continue;; esac
    printf '%s' "$top" | grep -Eq '^[a-z0-9][a-z0-9_-]{1,80}$' || continue
    git -C "$repo" cat-file -e "$to:$top/build.json" 2>/dev/null || continue
    git -C "$repo" cat-file -e "$to:$top/build.sh" 2>/dev/null || continue
    # nothing to render: no committed dist/ and no src/flake.nix (a Docker-only service such as infra-obs_reports, #1978);
    # render-dist would fail on it (no flake) and the push would never ship, so it ships from the push as before
    git -C "$repo" cat-file -e "$to:$top/dist" 2>/dev/null || git -C "$repo" cat-file -e "$to:$top/src/flake.nix" 2>/dev/null || continue
    case " $services " in *" $top "*) ;; *) services="${services:+$services }$top";; esac
  done < <(git -C "$repo" diff --no-renames --name-only "$from" "$to")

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

pushed_before=$before
if [ -n "${WATERMARK:-}" ] && commit "$WATERMARK" && git -C "$repo" merge-base --is-ancestor "$WATERMARK" "$before"; then before=$WATERMARK; fi

if [ "$event" = "push" ]; then
  need=$(render_inputs "$before" "$after")
  if [ -z "$need" ]; then emit ship "" "" "$after"
  elif [ -n "$(render_inputs "$pushed_before" "$after")" ]; then emit render "$need" "" ""
  else emit ship+render "$need" "$need" ""; fi
  exit 0
fi

# A courier dispatched by hand, or a render that failed: ship <after> as told (Ship's drift guard decides).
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
