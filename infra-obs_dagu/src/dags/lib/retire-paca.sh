#!/usr/bin/env bash
# Retirement of the paca stack on oci-apps (retired from the repo in #839). Run by ops_retire-paca on the VM over
# `bash -s -- <APPLY>`. APPLY=no: stop, back up, verify the restore. APPLY=yes: the same if not yet verified, then remove
# the six containers and their network. The five data volumes are KEPT: this script deletes no named volume.
# No container is removed unless the backup was restored from the store and compared.
# Env: AWS_*, RESTIC_REPOSITORY, RESTIC_PASSWORD. Guard: test_ops_retire-paca.py.
set -euo pipefail
DIR=${PACA_BACKUP_DIR:-/var/backups/retired/paca}
MARK_DIR=${PACA_DEPLOY_DIR:-/opt/containers/paca}
APPS="paca-gateway paca-web paca-api paca-realtime"
STORES="paca-postgres paca-valkey"
VOLS="paca_paca_postgres paca_paca_valkey paca_paca_backend_plugins paca_paca_frontend_plugins paca_paca_mcp_plugins"
NET=paca_paca-net
TAG=paca-retire
TOOL_IMAGE=alpine:3.21
TEST=paca-restore-test
TMP=""

die() { echo "FAILED: $*" >&2; exit 1; }
cleanup() {
  docker rm -f "$TEST" >/dev/null 2>&1 || true
  case "$TMP" in /tmp/paca-restore.*) rm -rf -- "$TMP" ;; esac
}
# listings are captured first: under pipefail `list | grep -q` can fail on a match (grep closes the pipe early)
listed() { local all; all=$("${@:2}") || die "cannot list: ${*:2}"; grep -qx "$1" <<<"$all"; }
have_container() { listed "$1" docker ps -a --format '{{.Names}}'; }
have_volume() { listed "$1" docker volume ls -q; }
running() { listed "$1" docker ps --format '{{.Names}}'; }
wait_pg() { # TCP only answers once the init restart is over
  local i; for i in $(seq 60); do docker exec "$1" pg_isready -h 127.0.0.1 -U paca -d paca >/dev/null 2>&1 && return 0; sleep "${PACA_WAIT:-2}"; done
  die "$1 never became ready"
}
row_counts() {
  docker exec "$1" psql -U paca -d paca -At -v ON_ERROR_STOP=1 -c "select schemaname||'.'||relname||' '||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, relname), false, true, '')))[1]::text from pg_stat_user_tables order by 1"
}
file_sums() { echo 'cd "$1" && find . -type f -exec sha256sum {} + | sort -k2'; }

backup() {
  local v c snap out r entries tables
  for c in $APPS $STORES; do have_container "$c" || die "container $c is missing: nothing backed up, nothing removed"; done
  for v in $VOLS; do have_volume "$v" || die "volume $v is missing"; done
  sudo mkdir -p "$DIR"; sudo chown "$(id -u):$(id -g)" "$DIR"; chmod 700 "$DIR"
  rm -f "$DIR/VERIFIED"

  docker stop $APPS >/dev/null            # no writer left while counting and dumping
  docker start paca-postgres >/dev/null; wait_pg paca-postgres
  row_counts paca-postgres > "$DIR/rowcounts.live.txt"
  docker exec paca-postgres pg_dump -U paca -d paca -Fc > "$DIR/paca-postgres.dump"
  [ -s "$DIR/paca-postgres.dump" ] || die "empty pg_dump"
  docker stop $STORES >/dev/null          # volumes are archived cold

  for v in $VOLS; do
    docker run --rm -v "$v:/vol:ro" "$TOOL_IMAGE" tar czf - -C /vol . > "$DIR/$v.tgz"
    docker run --rm -v "$v:/vol:ro" "$TOOL_IMAGE" sh -c "$(file_sums)" sh /vol > "$DIR/$v.files"
  done
  ( cd "$DIR" && sha256sum paca-postgres.dump rowcounts.live.txt ./*.tgz ./*.files > SHA256SUMS )

  restic cat config >/dev/null 2>&1 || die "restic repository not readable"
  out=$(restic backup "$DIR" --tag "$TAG" 2>&1) || { echo "$out"; die "restic backup"; }
  snap=$(printf '%s\n' "$out" | sed -n 's/^snapshot \([0-9a-f]\{8,\}\) saved$/\1/p')
  [ -n "$snap" ] || die "no snapshot id in restic output"

  # everything below reads what came back from the store, not the local files
  TMP=$(mktemp -d /tmp/paca-restore.XXXXXX)
  restic restore "$snap" --target "$TMP" >/dev/null
  r="$TMP$DIR"
  ( cd "$r" && sha256sum -c SHA256SUMS ) || die "restored checksums differ"

  docker rm -f "$TEST" >/dev/null 2>&1 || true
  docker run -d --name "$TEST" --network none --tmpfs /var/lib/postgresql/data -e POSTGRES_USER=paca -e POSTGRES_DB=paca \
    -e POSTGRES_HOST_AUTH_METHOD=trust "$(docker inspect -f '{{.Config.Image}}' paca-postgres)" >/dev/null
  wait_pg "$TEST"
  entries=$(docker exec -i "$TEST" pg_restore -l < "$r/paca-postgres.dump" | grep -vc '^;')
  docker exec -i "$TEST" pg_restore -U paca -d paca --exit-on-error < "$r/paca-postgres.dump" || die "test restore"
  row_counts "$TEST" | cmp - "$r/rowcounts.live.txt" || die "restored row counts differ"
  tables=$(wc -l < "$r/rowcounts.live.txt")

  for v in $VOLS; do
    docker run --rm -v "$r:/in:ro" "$TOOL_IMAGE" sh -c "mkdir /x && tar xzf /in/$v.tgz -C /x && $(file_sums)" sh /x \
      | cmp - "$r/$v.files" || die "restored files of $v differ"
  done

  { echo "snapshot $snap tag $TAG repository $RESTIC_REPOSITORY"
    echo "local $DIR"
    echo "pg_restore entries $entries, tables $tables, rows $(awk '{n+=$2} END{print n+0}' "$r/rowcounts.live.txt")"
    for v in $VOLS; do echo "volume $v files $(wc -l < "$r/$v.files")"; done
    cat "$DIR/SHA256SUMS"
    echo "test restore OK $(date -Is)"
  } > "$DIR/report.txt"
  echo "$snap" > "$DIR/VERIFIED"
  cat "$DIR/report.txt"
}

remove_containers() {
  local c v
  [ -s "$DIR/VERIFIED" ] || die "no verified backup"
  ( cd "$DIR" && sha256sum -c SHA256SUMS >/dev/null ) || die "local backup no longer matches its checksums"
  restic snapshots "$(cat "$DIR/VERIFIED")" >/dev/null || die "verified snapshot not in the store"
  for c in $APPS $STORES; do
    ! running "$c" || die "$c is running again: its data may be newer than the backup (run with APPLY=no)"
  done
  # the image pull-up discovers /opt/containers/*/; the marker keeps it from starting the stack again
  if [ -d "$MARK_DIR" ]; then date -Is | sudo tee "$MARK_DIR/.retired" >/dev/null; fi
  for c in $APPS $STORES; do ! have_container "$c" || docker rm "$c"; done
  if listed "$NET" docker network ls --format '{{.Name}}'; then docker network rm "$NET"; fi
  for c in $APPS $STORES; do ! have_container "$c" || die "$c still present"; done
  for v in $VOLS; do have_volume "$v" || die "volume $v is gone and should have been kept"; done
  echo "CONTAINERS REMOVED $(date -Is), volumes kept, snapshot $(cat "$DIR/VERIFIED")" | tee "$DIR/REMOVED"
}

main() {
  local apply=${1:-no} x left=""
  trap cleanup EXIT
  docker info >/dev/null 2>&1 || die "docker not reachable"
  for x in $APPS $STORES; do if have_container "$x"; then left=1; fi; done
  if [ -z "$left" ]; then echo "ALREADY_REMOVED: no paca container on this host"; return 0; fi
  # a verified backup is reused only while every store it came from is still stopped
  if [ "$apply" != yes ] || [ ! -s "$DIR/VERIFIED" ]; then backup; fi
  if [ "$apply" = yes ]; then remove_containers; else echo "APPLY=no: backup verified, nothing removed (containers left stopped)"; fi
}
main "$@" </dev/null
