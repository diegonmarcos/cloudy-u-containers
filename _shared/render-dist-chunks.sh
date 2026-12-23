#!/usr/bin/env bash
# render-dist-chunks.sh — split the services handed to render-dist into chunks, one render matrix job each (#2217).
# A _shared fan-out (engine.nix -> 114 services) does not fit one 45-minute, all-or-nothing render job; each chunk
# renders in its own job and render-dist's commit job commits only when EVERY chunk succeeded
# (render-dist-collect.sh), so the result is still all-or-nothing, just no longer one long run.
#
#   usage: render-dist-chunks.sh <size> <service>...
#   prints: a JSON array of space-separated chunks, in the given order, each service exactly once (duplicates dropped)
set -euo pipefail
size=${1:?size}; shift
printf '%s' "$size" | grep -Eq '^[1-9][0-9]*$' || { echo "chunk size must be a positive integer: $size" >&2; exit 2; }
[ "$#" -gt 0 ] || { echo "no services" >&2; exit 2; }
seen=" "; list=()
for s in "$@"; do case "$seen" in *" $s "*) continue;; esac; seen="$seen$s "; list+=("$s"); done
printf '%s\n' "${list[@]}" | jq -R . | jq -cs --argjson n "$size" '[range(0; length; $n) as $i | .[$i:$i+$n] | join(" ")]'
