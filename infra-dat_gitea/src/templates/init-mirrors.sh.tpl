#!/usr/bin/env bash
# Bootstrap Gitea admin + converge mirror repos
# Source: build.json .gitea.mirrors + .gitea.mirror_policy.exclude + secrets.yaml
# Run: automatically, as the ship engine's compose post-hook — declared in
#      build.json .compose.post_hook = "configs/init-mirrors.sh". The engine
#      wipes <DEPLOY_PATH>/.posthook-receipt, runs this script, and writes a
#      revision-scoped token there only if it exits 0, so a hook that did not
#      run cannot report green. The header used to claim "container-init calls
#      this"; nothing did. No systemd unit, cron entry, compose hook or ship
#      step referenced it, the deploy only COPIED it, and the mirror set only
#      ever moved when somebody ran it by hand.
# Idempotent: safe to run multiple times
#
# PRIVATE mirrors need auth_token in the migrate payload (anonymous clone of
# a private repo yields an empty mirror). Read at runtime from the
# GITHUB_MIRROR_TOKEN key of infra-dat_gitea/src/secrets.yaml (sops), whose
# _credentials.github_mirror record names its vault source. A private mirror
# that is, or would be, empty without it fails this script (see Verdict).
# The token is offered ONLY to converge_mirror calls for names NOT in
# mirror_policy.exclude, and excluded repos are DELETED by step 3.5 before any
# migrate is attempted — so it cannot sweep an excluded repo in.
set -uo pipefail
API="http://localhost:@PORT_HTTP@/api/v1"
CONTAINER="@CONTAINER_NAME@"

# ── Secrets ───────────────────────────────────────────────────────────
# Sourced, not inherited. The post-hook is invoked as
#   cd <DEPLOY_PATH> && ./configs/init-mirrors.sh
# with no environment of its own, so GITEA_ADMIN_* (and the optional
# GITHUB_MIRROR_TOKEN) have to be read from the dotenv the same deploy just
# wrote one directory up. Missing values are fatal here rather than three
# steps later as an opaque 401 from the token endpoint.
SECRETS_ENV="$(cd "$(dirname "$0")/.." && pwd)/.secrets"
if [ -f "$SECRETS_ENV" ]; then
  set -a; . "$SECRETS_ENV"; set +a
fi
for _required in GITEA_ADMIN_USER GITEA_ADMIN_PASSWORD GITEA_ADMIN_EMAIL; do
  eval "_required_value=\${$_required:-}"
  if [ -z "$_required_value" ]; then
    echo "[init-mirrors] FAILED: $_required is unset (looked in $SECRETS_ENV)" >&2
    exit 1
  fi
done

# One run at a time: two overlapping runs (2026-12-23) read each other's paused mirror_interval
# and left a twin's sync off. A second run waits for the first.
# oci-apps has BusyBox flock: only -s -x -u -n exist (-w broke the post-hook), so the wait is a loop.
exec 9>"${INIT_LOCK_FILE:-$(cd "$(dirname "$0")/.." && pwd)/.init-mirrors.lock}" \
  || { echo "[init-mirrors] FAILED: cannot open the lock file" >&2; exit 1; }
_waited=0
until flock -n 9; do
  [ "$_waited" -lt "${INIT_LOCK_WAIT:-900}" ] \
    || { echo "[init-mirrors] FAILED: another init-mirrors run holds the lock" >&2; exit 1; }
  sleep 1; _waited=$((_waited + 1))
done

# ── Per-repo outcome accounting ───────────────────────────────────────
# Every mirror used to be provisioned as
#   api -X POST ... && echo "  OK <repo>" || echo "  FAIL <repo>"
# which prints FAIL and exits 0. Twenty-nine repos could fail to migrate and
# this script still reported success — the same silent-skip class that left
# four declared mail accounts non-existent for a day while the MX accepted
# their mail. Counts live in FILES rather than shell variables because a
# variable incremented inside a pipeline or command-substitution subshell is
# discarded on subshell exit, which is exactly how a loop counts failures and
# then reports none.
TALLY_DIR=$(mktemp -d /tmp/.gitea-init-mirrors-tally.XXXXXX)
trap 'rm -rf "$TALLY_DIR"' EXIT
tally()       { echo "$2" >> "$TALLY_DIR/$1"; }
tally_count() { _c=$(cat "$TALLY_DIR/$1" 2>/dev/null | wc -l | tr -d ' '); echo "${_c:-0}"; }

# Admin credentials go to curl as a config on stdin (-K -), never as -u in
# argv, where every process on the VM can read them.
admin_curl() {
  printf 'user = "%s:%s"\n' \
    "$(printf '%s' "$GITEA_ADMIN_USER" | sed 's/[\\"]/\\&/g')" \
    "$(printf '%s' "$GITEA_ADMIN_PASSWORD" | sed 's/[\\"]/\\&/g')" | curl -K - "$@"
}
admin_auth_code() { admin_curl -s -o /dev/null -w '%{http_code}' "$API/user"; }
# The gate (gitea-gate, host network, :@PORT_HTTP@) starts as soon as the gitea
# container has STARTED, but gitea only creates its unix socket after its
# migrations finish. Until then the gate answers 502 (dial unix ... no such
# file), which the post-hook read as "admin password rejected" and then, after
# a successful change-password, as "still rejected (HTTP 502)". Wait for the
# gate to proxy a 200 from gitea's own health route before any API call.
wait_ready() {
  local tries=0 max="${INIT_MIRRORS_READY_TRIES:-80}" step="${INIT_MIRRORS_READY_STEP:-3}" code=000
  while :; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:@PORT_HTTP@/api/healthz" 2>/dev/null) || code=000
    [ "$code" = 200 ] && return 0
    tries=$((tries + 1))
    if [ "$tries" -ge "$max" ]; then
      echo "[init-mirrors] FAILED: gitea not ready via the gate after $max polls, ${step}s apart (last HTTP $code on /api/healthz)" >&2
      return 1
    fi
    sleep "$step"
  done
}
# gitea refuses to run its CLI as root (mustNotRunAsRoot), which is what a bare
# `docker exec` is, so every CLI call runs as the image's `git` user.
gitea_user() { docker exec -u git "$CONTAINER" gitea admin user "$@"; }
# The password never rides on argv: `docker exec -e NAME` (no value) forwards it
# from this script's environment, and the shell INSIDE the container expands it
# (same pattern as the OIDC secret below).
gitea_user_pw() {
  local sub="$1"; shift
  docker exec -u git -e GITEA_ADMIN_PASSWORD "$CONTAINER" sh -c \
    'sub="$1"; shift; exec gitea admin user "$sub" --password="$GITEA_ADMIN_PASSWORD" "$@"' sh "$sub" "$@"
}

# Step 1: Converge the admin user to the declared credential (idempotent)
# The create used to run as root and pipe through `grep -v "already exists" ||
# true`, so gitea's root refusal was swallowed and nothing ever applied
# GITEA_ADMIN_PASSWORD: the live password had drifted from the declared one and
# no ship noticed. Now the declared password is checked against the live API
# and, if it is rejected, applied with change-password and checked again. A
# rotation is a sops edit plus a ship, and a ship cannot go green while
# declared != live.
echo "-- Converging admin user --"
wait_ready || exit 1
export GITEA_ADMIN_PASSWORD
if ! out=$(gitea_user_pw create \
    --username "${GITEA_ADMIN_USER}" \
    --email "${GITEA_ADMIN_EMAIL}" \
    --admin \
    --must-change-password=false 2>&1); then
  case "$out" in
    *"already exists"*) ;;
    *) echo "[init-mirrors] FAILED: admin user create: $(printf '%s' "$out" | head -c 200)" >&2; exit 1 ;;
  esac
fi
if [ "$(admin_auth_code)" = 200 ]; then
  echo "  admin password matches the declared value"
else
  echo "  admin password differs from the declared value -- applying it"
  if ! gitea_user_pw change-password \
      --username "${GITEA_ADMIN_USER}" \
      --must-change-password=false >/dev/null 2>&1; then
    echo "[init-mirrors] FAILED: gitea admin user change-password exited non-zero" >&2
    exit 1
  fi
  code=$(admin_auth_code)
  if [ "$code" != 200 ]; then
    echo "[init-mirrors] FAILED: declared admin password still rejected after change-password (HTTP $code)" >&2
    exit 1
  fi
  echo "  admin password applied and verified"
fi

# Step 2: Get or create API token
echo "-- Obtaining API token --"
# Beside .secrets in the deploy dir (the same <DEPLOY_PATH> the post-hook
# runs from), not a second hardcoded copy of deploy.remote_path.
TOKEN_FILE="$(cd "$(dirname "$0")/.." && pwd)/.gitea-token"
if [ -f "$TOKEN_FILE" ]; then
  TOKEN=$(cat "$TOKEN_FILE")
else
  TOKEN=$(admin_curl -sf -X POST "$API/users/${GITEA_ADMIN_USER}/tokens" \
    -H "Content-Type: application/json" \
    -d '{"name":"init-mirrors","scopes":["all"]}' | jq -r '.sha1') || true
  if [ -n "$TOKEN" ] && [ "$TOKEN" != "null" ]; then
    echo "$TOKEN" > "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE"
    echo "  Token created and saved"
  else
    echo "  FAIL: could not create token"
    exit 1
  fi
fi

api() { curl -sf -H "Authorization: token $TOKEN" -H "Content-Type: application/json" "$@"; }

EXCLUDE_NAMES="@EXCLUDE_NAMES@"
is_excluded() { case " $EXCLUDE_NAMES " in *" $1 "*) return 0 ;; esac; return 1; }

# remove_excluded <name> — mirror_policy.exclude, enforced by DELETION.
remove_excluded() {
  local n="$1" meta
  if meta=$(api "$API/repos/@ORG@/$n" 2>/dev/null); then
    echo "REMOVING excluded repo @ORG@/$n (empty=$(printf '%s' "$meta" | jq -r '.empty'), size=$(printf '%s' "$meta" | jq -r '.size'), mirror=$(printf '%s' "$meta" | jq -r '.mirror'))"
    if api -X DELETE "$API/repos/@ORG@/$n" >/dev/null 2>&1; then
      echo "  REMOVED $n"
      tally mirrors_removed "$n"
    else
      echo "  FAIL removing excluded repo $n" >&2
      tally mirrors_remove_failed "$n: declared in mirror_policy.exclude but still present in Gitea"
    fi
  else
    echo "ABSENT @ORG@/$n (excluded)"
  fi
}

# converge_mirror <name> <upstream> <private:true|false>
#
# EXISTS used to be the end of it, so a private mirror first created by an
# anonymous clone stayed empty forever and was counted as healthy: 13 private
# mirrors sat at empty=true, mirror_updated=0001-01-01 while the SUMMARY said
# mirrors_exists=34 mirrors_degraded=0. Gitea cannot attach credentials to an
# existing mirror, and an empty repo holds nothing to lose, so it is deleted
# and migrated again with the token.
converge_mirror() {
  local name="$1" upstream="$2" private="$3" meta auth out
  # The derived set comes from cloud-infra's inventory, which lags a
  # build.json exclude edit by a whole consolidate; without this the
  # exclusion step would delete a repo and this step re-create it, now
  # WITH the token, in the same run.
  if is_excluded "$name"; then
    echo "SKIP $name (mirror_policy.exclude; still in the derived set)"
    return 0
  fi
  if meta=$(api "$API/repos/@ORG@/$name" 2>/dev/null); then
    if [ "$private" != true ] || [ "$(printf '%s' "$meta" | jq -r '.empty')" != true ]; then
      echo "EXISTS @ORG@/$name"
      tally mirrors_exists "$name"
      return 0
    fi
    if [ -z "${GITHUB_MIRROR_TOKEN:-}" ]; then
      echo "  WARN: $name is private, EMPTY, and GITHUB_MIRROR_TOKEN is not set"
      tally mirrors_degraded "$name: private, empty, no GITHUB_MIRROR_TOKEN"
      return 0
    fi
    echo "REPAIRING empty private mirror @ORG@/$name"
    if ! api -X DELETE "$API/repos/@ORG@/$name" >/dev/null 2>&1; then
      echo "  FAIL $name: could not delete the empty mirror for re-migrate" >&2
      tally mirrors_failed "$name: empty private mirror, delete for re-migrate failed"
      return 0
    fi
  fi

  echo "Creating mirror: @ORG@/$name <- $upstream"
  auth="{}"
  if [ "$private" = true ]; then
    if [ -z "${GITHUB_MIRROR_TOKEN:-}" ]; then
      echo "  WARN: $name is private and GITHUB_MIRROR_TOKEN is not set -- an anonymous clone yields an EMPTY mirror"
      tally mirrors_degraded "$name: private, no GITHUB_MIRROR_TOKEN — mirror will be empty"
    else
      auth=$(jq -n --arg t "$GITHUB_MIRROR_TOKEN" '{auth_token:$t}')
    fi
  fi
  PAYLOAD=$(jq -n \
    --arg clone_addr "$upstream" \
    --arg repo_name "$name" \
    --arg repo_owner "@ORG@" \
    --arg mirror_interval "@MIRROR_INTERVAL@" \
    --argjson private "$private" \
    --argjson auth "$auth" \
    '{clone_addr:$clone_addr, repo_name:$repo_name, repo_owner:$repo_owner, mirror:true, mirror_interval:$mirror_interval, private:$private, service:"github"} + $auth')
  # Every outcome lands in exactly one tally; the SUMMARY decides the exit
  # code. The migrate is synchronous and answers with the repo, so a private
  # mirror that came back empty WITH a token is a failure, not an OK.
  if out=$(api -X POST "$API/repos/migrate" -d "$PAYLOAD" 2>&1); then
    if [ "$auth" != "{}" ] && [ "$(printf '%s' "$out" | jq -r '.empty' 2>/dev/null)" != false ]; then
      echo "  FAIL $name: migrated with GITHUB_MIRROR_TOKEN but the mirror is still empty" >&2
      tally mirrors_failed "$name: private mirror empty after authenticated migrate"
    else
      echo "  OK $name"
      tally mirrors_created "$name"
    fi
  else
    echo "  FAIL $name: $(printf '%s' "$out" | head -c 200)" >&2
    tally mirrors_failed "$name: $(printf '%s' "$out" | head -c 120)"
  fi
}

# converge_interval <name> <interval> — build.json gitea.mirror_interval_overrides (#2134).
# The global interval is 1h, so a mirror whose reader is also its only writer's base (am-api
# pushes cloud-me-pvt-my-ai to GitHub and reads it back from this mirror) can lag by an hour.
# Gitea keeps mirror_interval per repo and takes it by PATCH; GET reports it normalised (1h0m0s),
# so the declared value is applied unconditionally (idempotent). 10m is Gitea's default floor
# (mirror.MIN_INTERVAL); a lower value is refused and counted as a failed converge.
converge_interval() {
  local name="$1" want="$2"
  if ! api "$API/repos/@ORG@/$name" >/dev/null 2>&1; then
    echo "  FAIL interval $name: repo not found"; tally mirrors_failed "$name: interval $want declared but the mirror does not exist"; return 0
  fi
  if api -X PATCH "$API/repos/@ORG@/$name" -d "$(jq -n --arg i "$want" '{mirror_interval:$i}')" >/dev/null 2>&1; then
    echo "INTERVAL @ORG@/$name = $want"
  else
    echo "  FAIL interval $name -> $want" >&2; tally mirrors_failed "$name: PATCH mirror_interval $want refused"
  fi
}

# ── retire_duplicate <old> <twin> (#2239 D1, Fable Dedupe 2) ─────────
# An OLD-NAME mirror left behind by a GitHub rename duplicates its current-name twin
# (same upstream, same objects). It is deleted ONLY when every condition holds, checked
# in this order, and any failure KEEPS it (tallied retire_kept, listed in the summary):
#   R1 both exist in Gitea and both are mirrors
#   R2 GitHub resolves the old name to the SAME repository id as the twin's upstream
#      (the rename redirect leads to the twin, not to an unrelated repo)
#   R3 no Gitea-only data: issues, pulls, releases, webhooks, deploy keys all zero (pulls
#      from the database, read-only, when the mirror has the pull-request unit off),
#      no <old>.wiki.git on disk, and the LFS store holds no object at all
#   R4 byte proof: every object reachable from ANY ref of the old repo exists in the
#      twin (git object ids are content hashes, so id presence is byte equality)
#   R5 no clone on this host names the old repo in any remote url (origin, the D2-alt
#      `gitea` promisor, a submodule; GitHub URLs too, since the agents' insteadOf rewrites
#      them to Gitea): deleting a promisor leaves that clone's dropped blobs unresolvable
#      (Fable Dedupe item 1 amendment). The clone volumes (mirror_policy.clone_reference_volumes)
#      are read through a read-only, network-less container; a volume that is missing or
#      holds no clone config makes the probe ERR, which keeps the repo.
# Real deletion needs the name in mirror_policy.retire_apply (canary, then one at a
# time). Before the API DELETE both mirrors' sync is PAUSED (mirror_interval 0) and
# R4 and R5 are re-run on the paused repos; the twin's interval is restored afterwards.
# The GitHub token goes on curl's stdin config, never on argv.
RETIRE_APPLY=" @RETIRE_APPLY@ "
GITEA_REPOS_DIR="${GITEA_REPOS_DIR:-/data/git/repositories/@ORG@}"
GITEA_LFS_DIR="${GITEA_LFS_DIR:-/data/git/lfs}"
CLONE_VOLUMES="@CLONE_VOLUMES@"
CLONE_IMAGE="@CLONE_IMAGE@"
in_gitea() { docker exec -u git "$CONTAINER" sh -c "$1" sh "${@:2}"; }
gh_repo_id() {
  [ -n "${GITHUB_MIRROR_TOKEN:-}" ] || { echo ""; return 0; }
  printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_MIRROR_TOKEN" \
    | curl -sfL -K - "https://api.github.com/repos/$1" 2>/dev/null | jq -r '.id // empty' 2>/dev/null
}
# prints "<missing> <total>" for objects of $2 checked against $3, or "ERR"
objects_missing() {
  in_gitea 'cd "$1" || exit 2; t=$(mktemp) || exit 2
    git --git-dir="$2.git" rev-list --objects --all > "$t" || { rm -f "$t"; exit 2; }
    n=$(wc -l < "$t" | tr -d " ")
    m=$(cut -d" " -f1 "$t" | git --git-dir="$3.git" cat-file --batch-check="%(objectname) %(objecttype)" | grep -c " missing$")
    rm -f "$t"; echo "$m $n"' "$GITEA_REPOS_DIR" "$1" "$2" 2>/dev/null || echo ERR
}
count_api() { api "$API/repos/@ORG@/$1/$2" 2>/dev/null | jq -r 'if type=="array" then length else "ERR" end' 2>/dev/null || echo ERR; }
# A pull mirror has the pull-request unit OFF (has_pull_requests=false), and Gitea answers
# /pulls with 404 then, so the API cannot prove "no PRs" (measured 2026-12-23: every retire
# candidate kept as pulls=ERR). With the unit off, the count comes from Gitea's own database,
# read-only, inside the container: PR issue rows of the repo plus pull_request rows that name
# it as head or base. The answer must be an integer, anything else is ERR (kept).
GITEA_DB="${GITEA_DB:-/data/gitea/gitea.db}"
count_pulls() {
  local meta="$1" name="$2" id c
  if [ "$(printf '%s' "$meta" | jq -r '.has_pull_requests')" != false ]; then count_api "$name" "pulls?state=all&limit=1"; return 0; fi
  id=$(printf '%s' "$meta" | jq -r '.id // empty' 2>/dev/null)
  case "$id" in '' | *[!0-9]*) echo ERR; return 0 ;; esac
  c=$(in_gitea '[ -r "$1" ] || exit 2; sqlite3 -readonly "$1" "SELECT (SELECT COUNT(*) FROM issue WHERE repo_id=$2 AND is_pull=1)+(SELECT COUNT(*) FROM pull_request WHERE head_repo_id=$2 OR base_repo_id=$2);"' "$GITEA_DB" "$id" 2>/dev/null) || { echo ERR; return 0; }
  case "$c" in '' | *[!0-9]*) echo ERR ;; *) echo "$c" ;; esac
}
# prints "<referencing configs> <configs read>" for old name $1 across CLONE_VOLUMES, or "ERR".
# Every volume must exist (docker run -v would CREATE a missing one) and hold a clone config.
clone_refs() {
  local o="$1" v args=""
  [ -n "$CLONE_VOLUMES" ] && [ -n "$CLONE_IMAGE" ] || { echo ERR; return 0; }
  for v in $CLONE_VOLUMES; do
    docker volume inspect "$v" >/dev/null 2>&1 || { echo ERR; return 0; }
    args="$args -v $v:/r/$v:ro"
  done
  # shellcheck disable=SC2086 # args is a list of -v mounts built above
  docker run --rm --pull never --network none --entrypoint sh $args "$CLONE_IMAGE" -c '
    o=$1; r=$2; shift 2; n=0; h=0
    for v in "$@"; do
      m=0
      for f in "$r/$v"/*/.git/config "$r/$v"/*/.git/modules/*/config "$r/$v"/*/.git/modules/*/modules/*/config; do
        [ -f "$f" ] || continue; m=$((m+1))
        grep -Ei "^[[:space:]]*(push)?url[[:space:]]*=" "$f" | grep -Eiq "[/:]$o(\.git)?/?[[:space:]]*\$" && h=$((h+1))
      done
      [ "$m" -gt 0 ] || exit 2
      n=$((n+m))
    done
    echo "$h $n"' sh "$o" /r $CLONE_VOLUMES 2>/dev/null || echo ERR
}
df_line() { df -Pk / 2>/dev/null | awk 'NR==2 {printf "%d KiB free (%.2f GiB, %.2f GB)", $4, $4/1048576, $4*1024/1e9}'; }
retire_keep() { echo "  KEEP $1 -> $2: $3"; tally retire_kept "$1 -> $2: $3"; }
retire_duplicate() {
  local old="$1" twin="$2" om tm oid tid up c k mt cr prev
  echo "RETIRE-CHECK @ORG@/$old (twin $twin)"
  om=$(api "$API/repos/@ORG@/$old" 2>/dev/null) || {
    echo "  ABSENT $old (already retired)"; tally retire_absent "$old"
    # a twin left paused (two init runs overlapping on the delete) gets its sync back
    case "$(api "$API/repos/@ORG@/$twin" 2>/dev/null | jq -r '.mirror_interval // empty' 2>/dev/null)" in
      0 | 0s) api -X PATCH "$API/repos/@ORG@/$twin" -d '{"mirror_interval":"@MIRROR_INTERVAL@"}' >/dev/null 2>&1 && echo "  RESUMED mirror sync of $twin (@MIRROR_INTERVAL@)" ;;
    esac
    return 0; }
  tm=$(api "$API/repos/@ORG@/$twin" 2>/dev/null) || { retire_keep "$old" "$twin" "R1 twin missing in Gitea"; return 0; }
  [ "$(printf '%s' "$om" | jq -r .mirror)" = true ] && [ "$(printf '%s' "$tm" | jq -r .mirror)" = true ] \
    || { retire_keep "$old" "$twin" "R1 not both mirrors"; return 0; }
  up=$(printf '%s' "$tm" | jq -r '.original_url // empty' | sed -E 's#\.git$##; s#^.*github\.com[:/]##')
  oid=$(gh_repo_id "$(printf '%s' "$om" | jq -r '.original_url // empty' | sed -E 's#\.git$##; s#^.*github\.com[:/]##')")
  tid=$(gh_repo_id "$up")
  { [ -n "$oid" ] && [ "$oid" = "$tid" ]; } || { retire_keep "$old" "$twin" "R2 GitHub old name does not resolve to the twin's upstream ($up): id '${oid:-none}' vs '${tid:-none}'"; return 0; }
  for k in "issues?state=all&type=issues&limit=1" "pulls?state=all&limit=1" "releases?limit=1" hooks keys; do
    case "$k" in pulls*) c=$(count_pulls "$om" "$old") ;; *) c=$(count_api "$old" "$k") ;; esac
    [ "$c" = 0 ] || { retire_keep "$old" "$twin" "R3 Gitea-only data: ${k%%\?*}=$c"; return 0; }
  done
  in_gitea 'test ! -e "$1/$2.wiki.git"' "$GITEA_REPOS_DIR" "$old" || { retire_keep "$old" "$twin" "R3 Gitea-only data: wiki repo present"; return 0; }
  # Fail closed: the probe must answer END (an unreachable container answers nothing).
  [ "$(in_gitea '[ -d "$1" ] || [ ! -e "$1" ] || exit 2; find "$1" -type f 2>/dev/null | head -1; echo END' "$GITEA_LFS_DIR" 2>/dev/null)" = END ] \
    || { retire_keep "$old" "$twin" "R3 the LFS store is not empty or not readable (LFS oids not compared)"; return 0; }
  mt=$(objects_missing "$old" "$twin")
  case "$mt" in "0 "[1-9]*) ;; *) retire_keep "$old" "$twin" "R4 objects missing in twin / total: $mt"; return 0 ;; esac
  cr=$(clone_refs "$old")
  case "$cr" in "0 "[1-9]*) ;; *) retire_keep "$old" "$twin" "R5 clone remotes on this host naming $old / configs read: $cr"; return 0 ;; esac
  echo "  PROVEN $old -> $twin: github id $oid, 0 of ${mt#* } objects missing, no Gitea-only data, 0 of ${cr#* } clone configs reference it"
  case "$RETIRE_APPLY" in *" $old "*) ;; *) echo "  DRY-RUN would delete $old (not in mirror_policy.retire_apply)"; tally retire_dryrun "$old"; return 0 ;; esac
  prev=$(printf '%s' "$tm" | jq -r '.mirror_interval // empty')
  case "$prev" in 0 | 0s) prev="@MIRROR_INTERVAL@" ;; esac   # never "restore" another run's pause
  for k in "$old" "$twin"; do
    api -X PATCH "$API/repos/@ORG@/$k" -d '{"mirror_interval":"0"}' >/dev/null 2>&1 \
      || { retire_keep "$old" "$twin" "could not pause mirror sync of $k"; [ -n "$prev" ] && api -X PATCH "$API/repos/@ORG@/$twin" -d "$(jq -n --arg i "$prev" '{mirror_interval:$i}')" >/dev/null 2>&1; return 0; }
  done
  mt=$(objects_missing "$old" "$twin"); cr=$(clone_refs "$old")
  if case "$mt" in "0 "[1-9]*) false ;; *) true ;; esac; then
    retire_keep "$old" "$twin" "R4 re-check after pause failed: $mt"
  elif case "$cr" in "0 "[1-9]*) false ;; *) true ;; esac; then
    retire_keep "$old" "$twin" "R5 re-check after pause failed: $cr"
  else
    echo "  BEFORE delete: $(df_line)"
    if api -X DELETE "$API/repos/@ORG@/$old" >/dev/null 2>&1; then
      echo "  RETIRED $old (twin $twin, 0 of ${mt#* } objects missing at delete time)"; echo "  AFTER delete: $(df_line)"
      tally retire_deleted "$old"
    else
      echo "  FAIL deleting $old" >&2; tally retire_failed "$old: proven duplicate but DELETE refused"
      api -X PATCH "$API/repos/@ORG@/$old" -d "$(jq -n --arg i "${prev:-@MIRROR_INTERVAL@}" '{mirror_interval:$i}')" >/dev/null 2>&1
    fi
  fi
  [ -n "$prev" ] && api -X PATCH "$API/repos/@ORG@/$twin" -d "$(jq -n --arg i "$prev" '{mirror_interval:$i}')" >/dev/null 2>&1
  return 0
}

# Step 3: Ensure the mirror OWNER exists
# The create used to discard its exit status (no `set -e` in this script), so a
# failure here was invisible — and it is not survivable: every repo below is
# created under this owner, so all 29 would then fail one by one.
#
# The owner may be a USER or an ORG, and here it is a user: @ORG@ is the same
# name as GITEA_ADMIN_USER created in step 1, so `GET /orgs/@ORG@` answers 404
# and `POST /orgs` then fails on the username collision. Checking only the org
# endpoint therefore turned a healthy instance into a hard `exit 1` before a
# single mirror was attempted — which is why 14 declared mirrors, among them
# cloud-u-containers, were silently absent while 17 pre-existing ones kept
# syncing. `/users/<name>` is checked first because that is what this deployment
# actually is; the org branch stays for a fresh instance where neither exists.
echo "-- Converging Gitea mirrors --"
if api "$API/users/@ORG@" >/dev/null 2>&1; then
  echo "Owner @ORG@ exists (user)"
elif api "$API/orgs/@ORG@" >/dev/null 2>&1; then
  echo "Owner @ORG@ exists (org)"
else
  echo "Creating org: @ORG@"
  if ! api -X POST "$API/orgs" -d '{"username":"@ORG@","visibility":"public"}' >/dev/null; then
    echo "  FAIL: could not create owner @ORG@ — no mirror can be created without it" >&2
    exit 1
  fi
fi

# Step 3.5: Enforce mirror_policy.exclude by REMOVAL, not just by omission
# The exclusion used to be applied only in the deriver, which drops the repo
# from the migrate block below — i.e. it prevented CREATION and nothing else.
# `diego/cloud-vault` was mirrored before the exclusion existed and simply
# stayed, so the credential store had a mirror in Gitea for months while the
# policy declaring it must not read as satisfied. It was harmless only because
# it was empty (private upstream, no GITHUB_MIRROR_TOKEN, anonymous clone) —
# and the WARN below actively instructs an operator to add that token, which
# is what would have started filling it.
#
# A policy that only guards creation silently fails after any manual action,
# and there was proof of exactly that. So the exclusion is now converged like
# everything else: present → deleted, absent → nothing. This runs BEFORE any
# migrate, so the excluded set is gone before a token is ever offered.
echo "-- Enforcing mirror_policy.exclude --"
@EXCLUDE_BLOCK@
# Step 4: Ensure each mirror repo exists
@MIRROR_BLOCK@
# Step 4a: retire old-name duplicate mirrors (#2239 D1) — after converge so a twin that
# was just created is not judged missing, before the interval step restores declared intervals.
echo "-- Retiring old-name duplicate mirrors (mirror_policy.retire_duplicates) --"
@RETIRE_BLOCK@
# Step 4b: per-repo mirror interval overrides (build.json gitea.mirror_interval_overrides)
@INTERVAL_BLOCK@

# ── SSO (#1147): converge the Authelia OIDC login source ─────────────
# Gated on GITEA_OIDC_CLIENT_SECRET (delivered from the sso-oidc-issue bundle in the
# private data repo). Unset => nothing runs and local + reverse-proxy login are unchanged.
# The secret travels by `docker exec -e` and is expanded inside the container: it is never on
# this host's curl/docker argv and never echoed. Failure is a WARN, not a failed ship: gitea
# login via the gate keeps working without the source.
if [ -n "${GITEA_OIDC_CLIENT_SECRET:-}" ]; then
  echo "-- Converging gitea OIDC login source (authelia) --"
  _sso_args='--name authelia --provider openidConnect --key gitea --secret "$GITEA_OIDC_CLIENT_SECRET" --auto-discover-url https://sso.diegonmarcos.com/.well-known/openid-configuration --scopes openid --scopes profile --scopes email --scopes groups'
  if docker exec -u git "$CONTAINER" gitea admin auth list 2>/dev/null | grep -qw authelia; then
    _sso_id="$(docker exec -u git "$CONTAINER" gitea admin auth list 2>/dev/null | awk '$2 == "authelia" {print $1}' | head -1)"
    docker exec -u git -e GITEA_OIDC_CLIENT_SECRET "$CONTAINER" sh -c "gitea admin auth update-oauth --id $_sso_id $_sso_args" >/dev/null 2>&1 \
      && echo "[init-mirrors] sso: authelia source updated" || echo "[init-mirrors] WARN: sso source update failed" >&2
  else
    docker exec -u git -e GITEA_OIDC_CLIENT_SECRET "$CONTAINER" sh -c "gitea admin auth add-oauth $_sso_args" >/dev/null 2>&1 \
      && echo "[init-mirrors] sso: authelia source added" || echo "[init-mirrors] WARN: sso source add failed" >&2
  fi
fi

# ── Verdict ───────────────────────────────────────────────────────────
# One machine-readable line, then the exit code.
#
# `degraded` (a private mirror that is or will be empty for want of
# GITHUB_MIRROR_TOKEN) is FATAL. It was a tolerated gap while no token was
# declared; secrets.yaml now declares one, so reaching this state means the key
# went missing from the deploy, and a phone cloning such a mirror gets an empty
# repo. That is a failed ship, not a WARN.
MIRRORS_CREATED=$(tally_count mirrors_created)
MIRRORS_EXISTS=$(tally_count mirrors_exists)
MIRRORS_FAILED=$(tally_count mirrors_failed)
MIRRORS_DEGRADED=$(tally_count mirrors_degraded)
MIRRORS_REMOVED=$(tally_count mirrors_removed)
MIRRORS_REMOVE_FAILED=$(tally_count mirrors_remove_failed)
RETIRE_DELETED=$(tally_count retire_deleted)
RETIRE_DRYRUN=$(tally_count retire_dryrun)
RETIRE_KEPT=$(tally_count retire_kept)
RETIRE_FAILED=$(tally_count retire_failed)
echo "[init-mirrors] RETIRE deleted=$RETIRE_DELETED dryrun=$RETIRE_DRYRUN kept=$RETIRE_KEPT failed=$RETIRE_FAILED absent=$(tally_count retire_absent)"
[ "$RETIRE_KEPT" -gt 0 ] && sed 's|^|[init-mirrors]   retire kept: |' "$TALLY_DIR/retire_kept"
echo "[init-mirrors] SUMMARY revision=${SHIP_REVISION:-unknown} org=@ORG@ mirrors_created=$MIRRORS_CREATED mirrors_exists=$MIRRORS_EXISTS mirrors_failed=$MIRRORS_FAILED mirrors_degraded=$MIRRORS_DEGRADED mirrors_removed=$MIRRORS_REMOVED mirrors_remove_failed=$MIRRORS_REMOVE_FAILED"

# An excluded repo that is still present is the exact failure this step exists
# to prevent, so it is fatal.
if [ "$MIRRORS_REMOVE_FAILED" -gt 0 ]; then
  echo "[init-mirrors] FAILED: $MIRRORS_REMOVE_FAILED excluded repo(s) still exist in Gitea:" >&2
  sed 's|^|[init-mirrors]   |' "$TALLY_DIR/mirrors_remove_failed" >&2
  exit 1
fi
if [ "$RETIRE_FAILED" -gt 0 ]; then
  echo "[init-mirrors] FAILED: $RETIRE_FAILED proven duplicate(s) could not be deleted:" >&2
  sed 's|^|[init-mirrors]   |' "$TALLY_DIR/retire_failed" >&2
  exit 1
fi
if [ "$MIRRORS_DEGRADED" -gt 0 ]; then
  echo "[init-mirrors] FAILED: $MIRRORS_DEGRADED private mirror(s) empty for want of GITHUB_MIRROR_TOKEN:" >&2
  sed 's|^|[init-mirrors]   |' "$TALLY_DIR/mirrors_degraded" >&2
  exit 1
fi
if [ "$MIRRORS_FAILED" -gt 0 ]; then
  echo "[init-mirrors] FAILED: $MIRRORS_FAILED mirror(s) did not converge:" >&2
  sed 's|^|[init-mirrors]   |' "$TALLY_DIR/mirrors_failed" >&2
  exit 1
fi
if [ "$((MIRRORS_CREATED + MIRRORS_EXISTS))" = 0 ]; then
  # A converge that converged nothing is not a success.
  echo "[init-mirrors] FAILED: not one mirror exists or was created — this script ran but did nothing" >&2
  exit 1
fi

echo "-- Done --"
