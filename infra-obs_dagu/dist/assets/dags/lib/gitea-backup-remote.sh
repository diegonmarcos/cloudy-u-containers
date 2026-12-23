# #2242 sourced by the two gitea backup DAGs: gitea_remote MODE runs lib/gitea-backup.sh on the gitea VM with the restic
# credentials sent on stdin (never in an argument list, never written to a file there).
_sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
gitea_remote() {
  {
    echo "export AWS_DEFAULT_REGION=eu-marseille-1"
    echo "export AWS_ACCESS_KEY_ID=$(_sq "$(printenv BACKUP_S3_ACCESS_KEY)")"
    echo "export AWS_SECRET_ACCESS_KEY=$(_sq "$(printenv BACKUP_S3_SECRET_KEY)")"
    echo "export RESTIC_PASSWORD=$(_sq "$(printenv RUSTIC_PASSWORD)")"
    echo "export RESTIC_REPOSITORY=$(_sq "$RUSTIC_REPO")"
    cat "$BACKUP_LIB/gitea-backup.sh"
  } | ssh -i /home/dagu/.ssh/vault_id_rsa -o StrictHostKeyChecking=no -o ConnectTimeout=20 -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    ubuntu@10.0.0.6 "sudo -n sh -s -- $1"
}
