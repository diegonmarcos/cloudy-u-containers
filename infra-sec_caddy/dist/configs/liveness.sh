#!/bin/sh
# Hub caddy liveness (#2057). Run by the container healthcheck (compose.nix) every interval.
#
# Why: on 2026-12-06 the hub caddy stayed "running" for hours while tcp :443 timed out on connect
# (process alive, accept stalled; the container sat at ~90% of its no-swap memory limit). Docker
# only restarts a container whose main process EXITS, and an "unhealthy" status alone restarts
# nothing. So this check does a real TCP connect to the layer4 listener and, after THRESHOLD
# consecutive failures, ends the caddy process; restart=unless-stopped then starts a fresh one.
#
# Each failure writes the cgroup memory state (memory.current/max/events/pressure) to the main
# process's stderr, so `docker logs caddy` keeps the evidence of the next stall.
#
# Overridable for the test (src/test/test-hub-liveness.sh): LIVENESS_HOST, LIVENESS_PORT,
# LIVENESS_STATE, LIVENESS_LOG, LIVENESS_CGROUP, LIVENESS_THRESHOLD, LIVENESS_GRACE, LIVENESS_KILL
# (kill is a shell builtin, so the test cannot stub it through PATH).
HOST="${LIVENESS_HOST:-127.0.0.1}"
PORT="${LIVENESS_PORT:-443}"
STATE="${LIVENESS_STATE:-/tmp/caddy-liveness-fails}"
LOG="${LIVENESS_LOG:-/proc/1/fd/2}"
CG="${LIVENESS_CGROUP:-/sys/fs/cgroup}"
THRESHOLD="${LIVENESS_THRESHOLD:-3}"
GRACE="${LIVENESS_GRACE:-10}"
KILL="${LIVENESS_KILL:-kill}"

log() { echo "[caddy-liveness] $*" >> "$LOG" 2>/dev/null || echo "[caddy-liveness] $*" >&2; }

# Fail safe: without a connect-only nc this check cannot tell a stall from a missing tool, and a
# missing tool must never restart a healthy edge. Report it and pass.
if ! nc --help 2>&1 | grep -q -- '-z'; then
  log "nc -z unavailable in this image: liveness not enforced"
  exit 0
fi

if nc -z -w 5 "$HOST" "$PORT" >/dev/null 2>&1; then
  echo 0 > "$STATE"
  exit 0
fi

n=$(cat "$STATE" 2>/dev/null || echo 0)
case "$n" in ''|*[!0-9]*) n=0;; esac
n=$((n + 1))
echo "$n" > "$STATE"
log "tcp $HOST:$PORT connect failed ($n/$THRESHOLD) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
for f in memory.current memory.max memory.events memory.pressure; do
  [ -r "$CG/$f" ] && log "$f: $(tr '\n' ' ' < "$CG/$f")"
done

if [ "$n" -ge "$THRESHOLD" ]; then
  echo 0 > "$STATE"
  pids=$(pidof caddy)
  log "restarting: ending caddy (pid $pids) so restart=unless-stopped starts a fresh process"
  # shellcheck disable=SC2086
  $KILL -TERM $pids 2>/dev/null
  sleep "$GRACE"
  pids=$(pidof caddy)
  # shellcheck disable=SC2086
  [ -n "$pids" ] && $KILL -KILL $pids 2>/dev/null
fi
exit 1
