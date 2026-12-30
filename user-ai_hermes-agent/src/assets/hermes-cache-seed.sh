#!/bin/sh
# hermes-cache-seed.sh (#2483) — compose pre_hook: copy the caches out of hermes-agent-data into their own volumes,
# once (the marker is written after a complete copy). Copy only: the originals stay where they are, hidden under the
# new mounts.
set -eu
for d in toolchain nixroot; do
  v="hermes-agent-cache-$d"
  docker volume inspect "$v" >/dev/null 2>&1 || docker volume create --label com.diegonmarcos.cache=reproducible "$v" >/dev/null
  docker run --rm -e D="$d" -v hermes-agent-data:/src:ro -v "$v:/dst" busybox:1.37 sh -c '
    set -eu
    if [ -e /dst/.seeded ]; then echo "[cache-seed] $D: already seeded"; exit 0; fi
    if [ -d "/src/$D" ]; then cp -a "/src/$D/." /dst/; chown "$(stat -c %u:%g "/src/$D")" /dst; else chown 10001:999 /dst; fi
    touch /dst/.seeded
    echo "[cache-seed] $D: seeded"'
done
