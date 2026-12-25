#!/bin/sh
# deploy-hold.sh — #2365 a redeploy of this container must not turn in-flight DAG runs into failures.
#
# The ship engine (cloudy-t-infra cloud-ship-container-step-deploy-run-hold.sh, declared in build.json deploy.run_hold)
# runs these inside the dagu container, around its compose payload:
#   wait <max_seconds> <poll_seconds>   before `down`: wait while a run is live. Past the bound, go on. Always exit 0
#                                       unless the Dagu API cannot be read (exit 1, the ship warns and goes on).
#   interrupt                           right after wait: stop every run still live through the API (Dagu records it
#                                       "aborted", which runs no failure handler, so nothing is posted to ci_dagu), mark
#                                       its record "interrupted by deploy" and add it to the ledger.
#   rerun                               after `up`: start once more each interrupted run whose DAG carries the label
#                                       `idempotent`. A run that was itself such a re-run is not started again.
#   sweep                       #2381 at container start, before the server (compose.nix entrypoint): a run still recorded
#                               "running" with no process was killed with an earlier container; record it "aborted",
#                               "interrupted by deploy", and add it to the ledger. No API call, so no handler runs; no re-run.
# A run that ends failed or succeeded on its own is never touched: its own handler alerts as always.
# A run is live when a process of this container carries its run id (or, for `dagu start` by hand, is its recorded
# pid): the API also lists runs left "running" by an earlier container, which nothing would ever finish.
# Ledger: <state>/interrupted.jsonl, one object per interrupted run {at, dag, runId, recordedAs, rerun}.
# Guard: src/dags/test_deploy-hold.py.
set -u

API=${DEPLOY_HOLD_API:-http://${DAGU_HOST:-127.0.0.1}:${DAGU_PORT:-8070}/api/v1}
RUNS_DIR=${DAGU_DAG_RUNS_DIR:-/var/lib/dagu/data/dag-runs}
STATE=${DEPLOY_HOLD_STATE:-/var/lib/dagu/data/deploy-hold}
LABEL=idempotent
REASON="interrupted by deploy"
STOP_WAIT=${DEPLOY_HOLD_STOP_WAIT:-90}
API_WAIT=${DEPLOY_HOLD_API_WAIT:-120}

say() { echo "[run-hold] $*"; }

is_live() { # <runId> <pid or empty>; its variables are its own: callers keep theirs
    # one pass over every command line, one argument per line; the id reaches awk in its environment, so that awk's own
    # command line never looks like the run
    cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' '\n' | id="$1" awk 'BEGIN { w = "--run-id=" ENVIRON["id"] } $0 == w { f = 1 } END { exit !f }' && return 0
    [ -n "$2" ] || return 1
    _cmd=$(cat "/proc/$2/cmdline" 2>/dev/null | tr '\0' ' ')
    case "$_cmd" in *--run-id=*) return 1 ;; *dagu\ start\ *) return 0 ;; esac
    return 1
}

# one compact JSON object per live running run; exit 1 when the API cannot be read
live_runs() {
    _body=$(curl -sf -m 10 "$API/dag-runs?status=1&limit=500") || return 1
    _rows=$(printf '%s' "$_body" | jq -c '.dagRuns[] | select(.status == 1)') || return 1
    printf '%s\n' "$_rows" | while IFS= read -r _r; do
        [ -n "$_r" ] || continue
        is_live "$(printf '%s' "$_r" | jq -r .dagRunId)" "$(printf '%s' "$_r" | jq -r '.process.pid // empty')" \
            && printf '%s\n' "$_r"
    done
    return 0
}

names() { printf '%s\n' "$1" | jq -r '"\(.name) \(.dagRunId)"' | tr '\n' ';'; }

do_wait() { # <max> <poll>
    _deadline=$(( $(date +%s) + $1 + 1 )) # whole seconds: never end before the bound
    while :; do
        _live=$(live_runs) || { say "cannot read the Dagu API at $API: not waiting"; return 1; }
        [ -n "$_live" ] || { say "no DAG run in flight"; return 0; }
        _left=$(( _deadline - $(date +%s) ))
        if [ "$_left" -le 0 ]; then
            say "bound of ${1}s passed, proceeding with: $(names "$_live")"
            return 0
        fi
        say "waiting (up to ${_left}s more) for: $(names "$_live")"
        if [ "$_left" -lt "$2" ]; then sleep "$_left"; else sleep "$2"; fi
    done
}

# the newest record of a status log. A line is a full JSON record, or a change record "~<checksum> {top, nodes}" on the
# lines before it: every run-level field under "top", only the changed nodes under "nodes" (step index or handler name)
last_record() {
    jq -Rnc 'reduce inputs as $l (null;
        if $l[0:1] == "~" then ($l[18:] | fromjson? // null) as $c
            | if . == null or $c == null then . else
                $c.top + with_entries(select(.key | IN("nodes", "onInit", "onExit", "onSuccess", "onFailure", "onAbort", "onWait")))
                | reduce ($c.nodes | to_entries[]) as $n (.;
                    if $n.key | test("^[0-9]+$") then .nodes[$n.key | tonumber] = $n.value else .[$n.key] = $n.value end)
              end
        else ($l | fromjson?) // . end) | select(. != null)' "$1"
}

status_file() { # <dag> <runId> -> the status log of the newest attempt
    find "$RUNS_DIR/$1" -path "*_$2/*" -name status.jsonl 2>/dev/null | sort | tail -n 1
}

do_interrupt() {
    _live=$(live_runs) || { say "cannot read the Dagu API at $API: interrupted runs NOT recorded"; return 1; }
    [ -n "$_live" ] || return 0
    mkdir -p "$STATE" || return 1
    printf '%s\n' "$_live" | while IFS= read -r _r; do
        _dag=$(printf '%s' "$_r" | jq -r .name)
        _id=$(printf '%s' "$_r" | jq -r .dagRunId)
        curl -sf -m 30 -X POST "$API/dag-runs/$_dag/$_id/stop" >/dev/null 2>&1 || say "stop refused for $_dag $_id"
        _f=$(status_file "$_dag" "$_id")
        _end=$(( $(date +%s) + STOP_WAIT ))
        while :; do
            _st=$( [ -n "$_f" ] && last_record "$_f" | jq -r .status )
            # the record is final once the run has left "running" and its process is gone
            if [ "${_st:-1}" != 1 ] && ! is_live "$_id" ""; then break; fi
            [ "$(date +%s)" -lt "$_end" ] || break
            sleep 1
        done
        case "${_st:-1}" in
            3) _new=$(last_record "$_f" | jq -c --arg e "$REASON" '.error = $e') && printf '%s\n' "$_new" >> "$_f" ;;
            # still running: Dagu is writing the record, so only the ledger takes it
            1) say "$_dag $_id did not stop within ${STOP_WAIT}s" ;;
            *) say "$_dag $_id ended on its own (status $_st): left as it is"; continue ;;
        esac
        _again=false
        case "$_id" in
            rerun-*) ;;
            *) printf '%s' "$_r" | jq -e --arg l "$LABEL" '((.labels // []) + (.tags // [])) | index($l)' >/dev/null && _again=true ;;
        esac
        jq -cn --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg d "$_dag" --arg i "$_id" --arg w "$REASON" --argjson a "$_again" \
            '{at: $at, dag: $d, runId: $i, recordedAs: $w, rerun: $a}' >> "$STATE/interrupted.jsonl"
        [ "$_again" = true ] && printf '%s' "$_r" | jq -c '{name, dagRunId, params: (.params // "")}' >> "$STATE/rerun.pending"
        say "INTERRUPTED by deploy: $_dag $_id (recorded, not a failure; re-run: $_again)"
    done
}

do_rerun() {
    [ -s "$STATE/rerun.pending" ] || return 0
    _end=$(( $(date +%s) + API_WAIT ))
    until curl -sf -m 5 "$API/dag-runs?limit=1" >/dev/null 2>&1; do
        [ "$(date +%s)" -lt "$_end" ] || { say "Dagu API not up after ${API_WAIT}s: re-runs stay pending"; return 1; }
        sleep 3
    done
    # taken before starting: a run is started at most once
    mv "$STATE/rerun.pending" "$STATE/rerun.taken" || return 1
    while IFS= read -r _r; do
        _dag=$(printf '%s' "$_r" | jq -r .name)
        _new=$(printf 'rerun-%s' "$(printf '%s' "$_r" | jq -r .dagRunId)" | cut -c1-64)
        _payload=$(printf '%s' "$_r" | jq -c --arg i "$_new" '{dagRunId: $i} + (if .params == "" then {} else {params} end)')
        if curl -sf -m 30 -X POST -H 'Content-Type: application/json' -d "$_payload" "$API/dags/$_dag/start" >/dev/null; then
            say "re-run started once: $_dag $_new"
        else
            say "re-run of $_dag FAILED to start"
        fi
    done < "$STATE/rerun.taken"
    rm -f "$STATE/rerun.taken"
}

do_sweep() {
    [ -d "$RUNS_DIR" ] || return 0
    mkdir -p "$STATE" || return 1
    # the newest attempt of every run: attempt directories sort by their start time
    find "$RUNS_DIR" -name status.jsonl 2>/dev/null | sort \
        | awk '{ d = $0; sub(/\/[^\/]*\/status\.jsonl$/, "", d); last[d] = $0 } END { for (d in last) print last[d] }' \
        | while IFS= read -r _f; do
        # cheap look first, most runs have ended (two lines: the last may be cut off)
        case "$(tail -n 2 "$_f")" in *'"status":1'*) ;; *) continue ;; esac
        _rec=$(last_record "$_f")
        [ "$(printf '%s' "$_rec" | jq -r .status)" = 1 ] || continue
        _id=$(printf '%s' "$_rec" | jq -r .dagRunId)
        _pid=$(printf '%s' "$_rec" | jq -r '.pid // empty')
        is_live "$_id" "$_pid" && continue
        _dag=$(printf '%s' "$_rec" | jq -r .name)
        _new=$(printf '%s' "$_rec" | jq -c --arg e "$REASON" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            '.status = 3 | .error = $e | .finishedAt = $at | .nodes |= ((. // []) | map(if .status == 1 then .status = 3 | .finishedAt = $at else . end))') || continue
        # a record cut off mid-write has no newline: start on a fresh line
        [ -z "$(tail -c 1 "$_f")" ] || echo >> "$_f"
        printf '%s\n' "$_new" >> "$_f"
        jq -cn --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg d "$_dag" --arg i "$_id" --arg w "$REASON" \
            '{at: $at, dag: $d, runId: $i, recordedAs: $w, rerun: false}' >> "$STATE/interrupted.jsonl"
        say "INTERRUPTED before this container started: $_dag $_id (recorded, not a failure)"
    done
}

case "${1:-}" in
    sweep) do_sweep ;;
    wait) do_wait "$2" "$3" ;;
    interrupt) do_interrupt ;;
    rerun) do_rerun ;;
    *) echo "usage: deploy-hold.sh wait <max_s> <poll_s> | interrupt | rerun | sweep" >&2; exit 64 ;;
esac
