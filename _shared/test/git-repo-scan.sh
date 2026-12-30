#!/usr/bin/env bash
# #2483 VM side of git-repo-guard.py, run as root over ssh: every .git directory a running container holds, in its
# own filesystem (image + writable layer) or in a mounted volume or host directory. Read-only. One TAB line each:
#   layer <container> <path inside the container>      mount <container> <volume name or host path> <path>
# then `scanned <containers>`. A find that fails or times out prints `error <container> <what>`.
n=0
look() { # <container> <dir> <maxdepth>: .git directories under dir, relative to it; never crosses a filesystem
  local out rc
  out=$(timeout 120 find "$2" -xdev -maxdepth "$3" -type d -name .git -prune -printf '/%P\n' 2>/dev/null); rc=$?
  [ "$rc" = 124 ] && printf 'error\t%s\ttimeout scanning %s\n' "$1" "$2"
  printf '%s\n' "$out"
}
for c in $(docker ps --format '{{.Names}}'); do
  n=$((n + 1))
  root=$(docker inspect -f '{{.GraphDriver.Data.MergedDir}}' "$c" 2>/dev/null)
  if [ -d "$root" ]; then
    look "$c" "$root" 12 | while IFS= read -r p; do case "$p" in error*) echo "$p" ;; ?*) printf 'layer\t%s\t%s\n' "$c" "$p" ;; esac; done
  else
    printf 'error\t%s\tno filesystem to scan\n' "$c"
  fi
  docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}|{{.Source}}{{println}}{{end}}' "$c" |
    while IFS='|' read -r name src; do
      # whole-system mounts of monitoring containers are not the container holding anything
      case "$src" in ""|/|/proc|/sys|/dev|/var/run/*|/run/*|/var/lib/docker|/var/lib/docker/containers|/nix|/nix/*) continue ;; esac
      [ -d "$src" ] || continue
      look "$c" "$src" 6 | while IFS= read -r p; do case "$p" in error*) echo "$p" ;; ?*) printf 'mount\t%s\t%s\t%s\n' "$c" "$name" "$p" ;; esac; done
    done
done
printf 'scanned\t%s\n' "$n"
