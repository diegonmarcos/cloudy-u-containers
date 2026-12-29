#!/bin/bash
# mail-backup.sh (#2235 #2473): runs ON oci-apps. Pause stalwart, copy its data volume, unpause, then
# tar + encrypt the copy, prove the file decrypts and lists, upload it to Drive (verified by md5) and remove
# every local file. MAIL_BACKUP_PASSWORD comes from the environment and is never printed.
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
CONTAINER="${MB_CONTAINER:-stalwart}"
VOLUME="${MB_VOLUME:-/var/lib/docker/volumes/stalwart_stalwart_data/_data}"
W="${MB_WORK:-$HOME/.cache/mail-backup}"
GWS_IMAGE="${GWS_IMAGE:-ghcr.io/diegonmarcos/google-workspace-mcp-binaries:latest}"
KEY_FILE="${GDB_KEY_FILE:-/opt/containers/google-workspace-mcp/.secrets.d/GOOGLE_SERVICE_ACCOUNT_KEY}"
MIN_FREE_MB="${MB_MIN_FREE_MB:-6000}"
[ -n "${MAIL_BACKUP_PASSWORD:-}" ] || { echo "FAIL: no password"; exit 1; }
PAUSED=0
cleanup() {
  [ "$PAUSED" = 1 ] && docker unpause "$CONTAINER" >/dev/null
  PAUSED=0
  sudo rm -rf "${W:?}/snap" "${W:?}/out"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
mkdir -p "$W/out"; chmod 700 "$W"
free=$(df -Pm "$W" | awk 'NR==2{print $4}')
[ "$free" -ge "$MIN_FREE_MB" ] || { echo "FAIL: only ${free}MB free, need ${MIN_FREE_MB}MB"; exit 1; }
docker pause "$CONTAINER" >/dev/null; PAUSED=1
rc=0; sudo timeout 300 cp -a "$VOLUME" "$W/snap" || rc=$?
docker unpause "$CONTAINER" >/dev/null; PAUSED=0
[ "$rc" = 0 ] || { echo "FAIL: copy of the mail volume (rc $rc)"; exit 1; }
F="$W/out/stalwart-$(date +%Y%m%d).tar.gz.enc"
sudo tar -C "$W/snap" -czf - . | openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:MAIL_BACKUP_PASSWORD -out "$F"
# restore check: the file that is uploaded decrypts and is a readable archive with content
n=$(openssl enc -d -aes-256-cbc -pbkdf2 -pass env:MAIL_BACKUP_PASSWORD -in "$F" | tar -tzf - | wc -l)
[ "$n" -gt 1 ] || { echo "FAIL: the encrypted copy lists no files"; exit 1; }
echo "encrypted copy: $(basename "$F") $(du -m "$F" | cut -f1)MB, $n entries"
docker run --rm -v "$W/out:/out:ro" -v "$D:/job:ro" -v "$KEY_FILE:/run/secrets/GOOGLE_SERVICE_ACCOUNT_KEY:ro" \
  --entrypoint /app/.venv/bin/python "$GWS_IMAGE" -W ignore /job/mail-backup.py "/out/$(basename "$F")"
