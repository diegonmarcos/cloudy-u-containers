# #2452 one-day local retention of database dumps, only after the bucket copy is verified. Inlined into the collector's
# shell (bash on oci-apps) by ops_backup-databases, after a successful restic backup, with the restic environment set.
#   backup_retention <snapshot tag>
# A dump is VERIFIED when `restic dump` of the latest snapshot of that tag exits 0 and returns bytes with the sha256 of
# the local file (the object is in the bucket and is that file, size included). Removed: a verified dump that has a NEWER
# verified dump of the same name. Kept: the newest verified copy of every dump, and every unverified file. A databases/
# file is removed only together with its identical collected/ twin. An unverified file prints RETENTION_FAILED; the end
# prints RETENTION_DONE. The directories are literal on purpose: no removal here can expand to another path.
backup_retention() {
  br_tag=$1; br_ok=""
  for br_f in /var/backups/collected/*.gz; do
    [ -f "$br_f" ] || continue
    br_want=$(sha256sum < "$br_f")
    br_got=$(set -o pipefail; restic dump --tag "$br_tag" latest "$br_f" 2>/dev/null | sha256sum) || br_got=failed
    if [ "$br_got" = "$br_want" ]; then
      br_ok="$br_ok${br_f##*/}
"
    else
      echo "RETENTION_FAILED ${br_f##*/}: bucket copy missing or different, local copy kept"
    fi
  done
  # sorted by name then stamp: a line is removable when the next line has the same name with another stamp
  br_list=$(printf '%s' "$br_ok" | sed -n 's/^\(.*\)-\([0-9]\{8\}\)\(\..*\)$/\1\3 \2 &/p' | LC_ALL=C sort -k1,1 -k2,2)
  br_prev_key=""; br_prev=""
  while read -r br_key br_stamp br_name; do
    [ -n "$br_name" ] || continue
    if [ "$br_key" = "$br_prev_key" ]; then
      cmp -s "/var/backups/databases/$br_prev" "/var/backups/collected/$br_prev" && rm -f "/var/backups/databases/${br_prev:?}"
      rm -f "/var/backups/collected/${br_prev:?}"
      echo "retention: removed $br_prev (verified in the bucket, a newer verified copy is kept)"
    fi
    br_prev_key=$br_key; br_prev=$br_name
  done <<BR_LIST
$br_list
BR_LIST
  echo RETENTION_DONE
}
