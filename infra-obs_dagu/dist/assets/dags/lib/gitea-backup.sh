#!/bin/sh
# #2242 gitea's sole-copy data off-host. Runs as root on the gitea VM (`sh -s` on stdin, RESTIC_* and AWS_* in the environment).
#   backup   consistent copy of gitea.db + config, keys, LFS, uploads and every repository that is NOT a pull mirror -> restic, tag gitea
#   restore  restores the newest gitea snapshot into a scratch directory, checks it, removes it
#   check    exit 1 when the newest gitea snapshot is missing, older than GITEA_MAX_HOURS, or holds no gitea.db bytes
# GitHub pull mirrors are excluded: GitHub holds them. A repository flagged mirror without a mirror row has no upstream: included.
set -eu
mode=$1
DATA=${GITEA_DATA:-/var/lib/docker/volumes/gitea_gitea_data/_data}
STAGE=${GITEA_STAGE:-/var/backups/gitea-staging}
SCRATCH=${GITEA_SCRATCH:-/var/tmp}
MAX_HOURS=${GITEA_MAX_HOURS:-26}
# what besides the database and the sole-copy repositories is not regenerable (indexers, queues, logs, repo-archive are)
KEEP_DIRS="gitea/conf gitea/jwt gitea/attachments gitea/avatars gitea/repo-avatars gitea/packages gitea/actions_artifacts gitea/actions_log gitea/home git/lfs ssh custom"
export TZ=UTC
SOLE="select lower(owner_name) || '/' || lower_name || ' ' || is_empty from repository where is_mirror = 0 or id not in (select repo_id from mirror) order by 1"
rs() { restic --retry-lock 30m "$@"; }
die() { echo "ERROR: $*" >&2; exit 2; }
q() { sqlite3 "$1" "$2"; }

case "$mode" in
  backup)
    [ -s "$DATA/gitea/gitea.db" ] || die "no gitea.db under $DATA"
    [ -s "$DATA/gitea/conf/app.ini" ] || die "no app.ini under $DATA"
    rs cat config >/dev/null || die "restic repository not readable"
    rm -rf "$STAGE"; mkdir -p "$STAGE"; chmod 700 "$STAGE"
    trap 'rm -rf "$STAGE"' EXIT
    sqlite3 -cmd '.timeout 30000' "$DATA/gitea/gitea.db" ".backup '$STAGE/gitea.db'"
    [ "$(q "$STAGE/gitea.db" 'pragma integrity_check')" = ok ] || die "the database copy fails integrity_check"
    repos=$(q "$STAGE/gitea.db" 'select count(*) from repository')
    users=$(q "$STAGE/gitea.db" 'select count(*) from user')
    q "$STAGE/gitea.db" "$SOLE" > "$STAGE/sole"
    printf 'repos %s\nusers %s\n' "$repos" "$users" > "$STAGE/manifest"
    set -- "$STAGE"
    for d in $KEEP_DIRS; do [ -e "$DATA/$d" ] && set -- "$@" "$DATA/$d"; done
    while read -r r empty; do
      g="$DATA/git/repositories/$r.git"
      if [ -d "$g" ]; then set -- "$@" "$g"; elif [ "$empty" != 1 ]; then die "sole-copy repository $r is not on disk"; fi
      [ -d "$DATA/git/repositories/$r.wiki.git" ] && set -- "$@" "$DATA/git/repositories/$r.wiki.git"
    done < "$STAGE/sole"
    rs backup --host gitea --tag gitea "$@"
    rs forget --host gitea --tag gitea --group-by host,tags --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune
    echo "gitea backup OK: $repos repositories in the database, $(wc -l < "$STAGE/sole" | tr -d ' ') without an upstream"
    ;;
  restore)
    need=$(rs stats latest --tag gitea --mode restore-size --json | sed -n 's/.*"total_size":\([0-9]*\).*/\1/p')
    free=$(df -Pk "$SCRATCH" | awk 'NR==2 {print $4}')
    [ -n "$need" ] && [ "$free" -gt $((need / 1024 + 1048576)) ] || die "no room for the restore test (need ${need:-?} bytes + 1 GiB, free ${free} KiB)"
    T=$(mktemp -d "$SCRATCH/gitea-restore.XXXXXX")
    trap 'rm -rf "$T"' EXIT
    rs restore latest --tag gitea --target "$T"
    db="$T$STAGE/gitea.db"; data="$T$DATA"
    [ -s "$db" ] || die "restore: gitea.db missing"
    [ "$(q "$db" 'pragma integrity_check')" = ok ] || die "restore: gitea.db fails integrity_check"
    [ -s "$data/gitea/conf/app.ini" ] || die "restore: app.ini missing"
    [ "$(printf 'repos %s\nusers %s\n' "$(q "$db" 'select count(*) from repository')" "$(q "$db" 'select count(*) from user')")" = "$(cat "$T$STAGE/manifest")" ] \
      || die "restore: repository/user counts differ from the manifest"
    q "$db" "$SOLE" > "$T/sole"
    n=0
    while read -r r empty; do
      [ "$empty" = 1 ] && continue
      git -c safe.directory='*' --git-dir "$data/git/repositories/$r.git" fsck --no-progress >/dev/null || die "restore: git fsck fails for $r"
      n=$((n + 1))
    done < "$T/sole"
    q "$db" 'select distinct oid from lfs_meta_object' > "$T/oids"
    while read -r oid; do
      f="$data/git/lfs/$(echo "$oid" | cut -c1-2)/$(echo "$oid" | cut -c3-4)/$(echo "$oid" | cut -c5-)"
      [ -f "$f" ] && [ "$(sha256sum < "$f" | cut -d' ' -f1)" = "$oid" ] || die "restore: LFS object $oid missing or corrupt"
    done < "$T/oids"
    echo "restore test OK: database, app.ini, $n sole-copy repositories, $(wc -l < "$T/oids" | tr -d ' ') LFS objects"
    ;;
  check)
    snaps=$(rs snapshots --host gitea --tag gitea --json) || die "cannot list snapshots"
    last=$(printf '%s' "$snaps" | grep -o '"time":"[^"]*"' | cut -d'"' -f4 | sort | tail -1)
    [ -n "$last" ] || { echo "EMPTY: no gitea snapshot in the repository"; exit 1; }
    # the host's `date` is busybox: it takes "YYYY-MM-DD HH:MM:SS" only, not restic's fraction and offset
    at=$(date -u -d "$(printf '%s' "$last" | sed -E 's/^([0-9-]+)T([0-9:]+).*/\1 \2/')" +%s) || die "unreadable snapshot time $last"
    off=$(printf '%s' "$last" | sed -nE 's/.*([+-])([0-9]{2}):([0-9]{2})$/\1 \2 \3/p')
    if [ -n "$off" ]; then
      set -- $off
      s=$(( (1$2 - 100) * 3600 + (1$3 - 100) * 60 ))
      if [ "$1" = + ]; then at=$((at - s)); else at=$((at + s)); fi
    fi
    age=$(( ($(date +%s) - at) / 3600 ))
    [ "$age" -le "$MAX_HOURS" ] || { echo "STALE: newest gitea snapshot is $age h old (limit $MAX_HOURS h)"; exit 1; }
    files=$(rs ls --json latest --host gitea --tag gitea) || die "cannot list the newest snapshot"
    size=$(printf '%s\n' "$files" | grep -F "\"path\":\"$STAGE/gitea.db\"" | sed -n 's/.*"size":\([0-9]*\).*/\1/p')
    [ "${size:-0}" -gt 0 ] || { echo "EMPTY: the newest gitea snapshot holds no gitea.db"; exit 1; }
    echo "FRESH: gitea snapshot $age h old, gitea.db $size bytes"
    ;;
  *) echo "usage: $0 backup|restore|check" >&2; exit 2 ;;
esac
