#!/bin/sh
# Dispatch runner — run one agent task and make a turn-capped run impossible to
# mistake for a finished one.
#
# Both engines end an exhausted run the same quiet way: they print a note and
# exit 0. hermes prints "Iteration budget exhausted (N/M)" or "Reached maximum
# iterations (M)"; goose prints "I've reached the maximum number of actions I can
# do without user input". To anything reading the log tail — and to the operator
# skimming it — a partial answer with rc=0 looks exactly like a delivered one.
# Wave-3 slot 444 burned 1 hour 57 minutes that way and reported nothing.
#
# So the run's own log is scanned afterwards, a hit is shouted in a banner, and
# the exit code becomes 86. Nothing about the engines changes; the loudness lives
# here, where every dispatched task already passes through.
#
# claude (#508) fails open a THIRD way, and it is the loudest one: on a session limit
# `claude -p` writes ONE ~53-byte line and exits 0. So for claude a SMALL log means broken and
# an EMPTY one means healthy — `-p` prints only the final text, and an agent that worked and
# answered tersely prints almost nothing. A size-only poll reads that exactly backwards, which
# is why the test below is size AND shape, never size alone.
#
# #510: this file is VERSIONED at cloud-u-containers/_dispatch/run.sh. The copy in
# ~/git/_dispatch/ is a one-line shim that execs this one, so a fix lands with `git pull` and
# the tester (test-dispatch-fail-opens.sh beside it) runs against the file that actually fires.
# Before #510 the only copy was unversioned, untested, and hand-edited beside `.bak512` backups.
#
# WHY a top-level _dispatch/ and not _shared/ or a service dir: cloud-infra's Ship deploys
# <dir>/src/** and <dir>/build.json, and fans ANY _shared/** change out to every engine
# consumer. A runner edit must never recreate the containers the agents are running in. The
# tester is therefore registered in cloud-infra's 9_others/test-registry.json (with `path`),
# whose CI checks this repo out as a_solutions/ — not in a service build.json.
#
# Exit codes — every one of them means "this run did NOT do its work; do not read it as done":
#   86 MAX_TURNS_EXHAUSTED  87 SESSION_LIMIT  88 AWAITED_WAKEUP
#   89 BRIEF_UNREADABLE     90 AUTH_PREFLIGHT_FAILED  91 NOT_ISOLATED
#   92 NO_FINAL_REPORT
#
# Usage: run.sh <hermes|goose|claude> <slot> <prompt-file> <log-file> [model]
#   env DISPATCH_REPOS=<repo>[,<repo>...]  (set by fire.sh) the slot's worktrees; the FIRST is
#       where the agent starts. Unset = exactly one worktree in the slot, as before.
#   env DISPATCH_RESUME_ROUNDS=<n>  (default 3) see #717 at the claude resume loop.
# The caller must redirect this script's own output into <log-file>:
#   docker exec -d C sh -c "run.sh hermes 444 /…/hermes-444.md /…/hermes-444.log \
#                             > /…/hermes-444.log 2>&1"
#
# [model] applies to the claude engine only and DEFAULTS TO sonnet, so every existing
# four-argument call site keeps its current behaviour untouched. It exists because Diego
# names the engine per ticket ("deploy a fable agent", #512) and the alternative — a second
# copy of this script with one word changed — is the per-ticket-copy defect prep.sh's own
# header was written to kill. The model is an ARGUMENT, not a new file.
set -u
# #2332 a dispatched run is a worker: the c3-infra hooks take the Agent profile (no orchestrator context or stop pushes).
export C3_PROFILE=agent

ENGINE=$1
SLOT=$2
PROMPT=$3
LOG=$4
# #510 fix: LOG (and everything derived from it — .raw, .preflight, .outer) must survive the
# later `cd _work/$SLOT`. A relative logs/ path resolved post-cd lands in the worktree, the
# preflight redirect fails (rc=2), and the auth guard misreads its own broken pen as a dead
# login — four slots refused on 2026-09-25 with auth fully alive. Absolutize at entry.
case "$LOG" in /*) ;; *) LOG=$PWD/$LOG ;; esac
mkdir -p "$(dirname "$LOG")"
MODEL=${5:-sonnet}

# Same resolution prep.sh uses, so both halves of a dispatch agree on where the slot lives.
# #508: `claude` shares goose's ROOT on purpose — both containers mount the same cloud-git-tree
# volume at the same path. The tester points DISPATCH_ROOT at a scratch tree; nothing in
# production sets it.
case "$ENGINE" in
  hermes) ROOT=/opt/data/git ;;
  *)      ROOT=/home/appuser/git ;;
esac
ROOT=${DISPATCH_ROOT:-$ROOT}

echo "=== $ENGINE $SLOT START $(date -u +%FT%TZ)"

# #717: the exit line in the slot's marker is written HERE, by trap, on every way out — the
# early refusals, the normal end, and a TERM/INT/HUP (the trap runs once the engine child has
# exited). It used to be written by the caller after this script returned, and the hand-typed
# fire one-liners in use on 2026-10-01 wrote it only if their shell survived. A SIGKILL (a
# container recreate) still cannot be trapped; then the marker holds a "RUN start pid=" line
# with no exit line, which is itself the verdict: killed, not finished.
MARK=$(dirname "$LOG")/dispatch-$SLOT.marker
echo "RUN start pid=$$ $(date -u +%FT%TZ)" >> "$MARK"
# #2330: Cloud C3 Stores > Agents. claude publishes itself through its own hooks; hermes and goose have none, so their run is posted from here with the
# c3-infra tracker (design: c3-infra rules/agent-tracker.md): kind=external, a beat each minute, ended on the way out. It never fails a run.
TRACKER=$(cd "$(dirname "$0")" && pwd)/../.claude/hooks/c3/agent-tracker.sh
BEAT=
track() { [ "$ENGINE" = claude ] || [ ! -f "$TRACKER" ] || bash "$TRACKER" external "$ENGINE" "dispatch-$SLOT-$$" "$1" < /dev/null > /dev/null 2>&1; return 0; }
trap 'rc=$?; [ -z "$BEAT" ] || { kill "$BEAT" 2>/dev/null; track ended; }; echo "FIRE exit rc=$rc $(date -u +%FT%TZ)" >> "$MARK"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# #510 (b): the engine cannot read its brief. 2026-09-24 the briefs were docker-cp'd in as uid
# 1001 mode 0600 while every agent runs as 10001: each agent read "Permission denied", said so
# in a ~1.5KB log, and exited rc=0. Nothing downstream can tell that from a terse success, so
# test the precondition HERE, as the uid the engine will run as, before anything is spent.
# prep.sh repairs ownership when it can (it is the one declaration for workspace scaffolding);
# this is the backstop for when it could not, or was never given the brief.
if [ ! -r "$PROMPT" ]; then
  echo
  echo "################################################################"
  echo "##  BRIEF UNREADABLE — $ENGINE $SLOT NEVER RAN"
  echo "##  $(ls -ln "$PROMPT" 2>&1)"
  echo "##  runner uid=$(id -u). Fix ownership (prep.sh <..> <brief> as root)"
  echo "##  and re-fire. No engine was started."
  echo "################################################################"
  echo "=== $ENGINE $SLOT END rc=89 BRIEF_UNREADABLE $(date -u +%FT%TZ)"
  exit 89
fi

if [ "$ENGINE" != claude ] && [ -f "$TRACKER" ]; then
  track started
  ( while sleep 60; do track working; done ) > /dev/null 2>&1 &
  BEAT=$!
fi

# No pipe into tee: this script's stdout IS the log, and a pipeline would hand
# back tee's exit status instead of the engine's under a shell with no pipefail.
case "$ENGINE" in
  hermes)
    /opt/hermes/bin/hermes --yolo --in /opt/data/git \
      -z "Read $PROMPT in full and carry out exactly what it specifies. That file is your complete instruction set." 2>&1
    RC=$?
    ;;
  goose)
    goose run --no-session -i "$PROMPT" 2>&1
    RC=$?
    ;;
  claude)
    # Capture the ENGINE's own output apart from this script's banners, so the size test below
    # measures claude and not the decoration around it. Then replay it into the log unchanged.
    # NOT mktemp. #442's /tmp reaper deleted this file out from under slot 496 mid-run: the fd
    # stayed valid so claude kept writing into an UNLINKED inode, then `cat "$OUT"` found
    # nothing and 18 minutes of output was unrecoverable. rc was still 0, so the slot read as a
    # terse success. The capture file must live beside the log, which nothing reaps.
    OUT=$(dirname "$LOG")/dispatch-$SLOT.raw
    : > "$OUT"
    # Recorded because a slot's model is otherwise unrecoverable after the fact, and "which
    # engine actually ran this?" is a question I have had to answer from log shape alone.
    echo "--- claude model=$MODEL effort=high"
    # #633 — ISOLATION. This used to be one fail-open line, two defects in twelve words:
    #     cd /home/appuser/git/_work/"$SLOT" 2>/dev/null || true
    # The path is the SLOT directory, one level ABOVE the workspace prep.sh actually creates
    # ($ROOT/_work/$SLOT/<repo>), so the cd "succeeded" into a directory that is not a checkout
    # at all; and `|| true` forgave it when even that was missing. Either way the agent started
    # outside any worktree, read its brief's absolute ~/git/<repo> path, and worked in the
    # SHARED tree beside every sibling. Three collisions were measured on 2026-09-29: an
    # agent's edits vanished when a sibling's `./build.sh workflow` regenerated ~27 dist files
    # wholesale, another agent's in-progress FleetIdentity.kt and Fleet.kt were swept into a
    # SIBLING's commit (ad211a7f8, so those files are attributed to the wrong ticket), and
    # .git/index.lock contended twice.
    #
    # prep.sh has made these slots detached, LOCKED worktrees since #487. The isolation was
    # already built and simply never entered. So enter it — and REFUSE the slot when what is
    # there is not a linked worktree. The test is exact: a linked worktree's own git dir lives
    # under <source>/.git/worktrees/, which the shared checkout's never does. That is what
    # makes two agents in one tree unfireable rather than merely discouraged.
    #
    # Nothing here relaxes a guard. `worktree add --detach` creates NO branch, so the
    # no-branches rule and the branch guard are untouched; the per-worktree pre-push hook
    # (#481) and the source repo's own hooks still apply inside the workspace.
    #
    # #717/#658: one worktree PER REPO. A brief that spans repos used to get a slot for one of
    # them and the SHARED checkout for the rest — and the shared index is where staged work was
    # swept into a sibling's commit, where an aborted rebase's autostash went dangling and took
    # 15 files with it, and where a stale index nearly reverted a shipped feature. fire.sh now
    # preps every repo it is given into this slot and names them in DISPATCH_REPOS; EVERY
    # workspace here must be a linked worktree, and the first named is where the agent starts.
    WS=; WSL=; N=0; REASON=
    for c in "$ROOT"/_work/"$SLOT"/*; do
      [ -e "$c/.git" ] || continue
      N=$((N + 1)); WSL="$WSL $c"
      GD=$(git -C "$c" rev-parse --absolute-git-dir 2>/dev/null)
      case "$GD" in
        */.git/worktrees/*) ;;
        *) REASON="$c is not a linked worktree (git dir: ${GD:-none}); an agent there would share a tree with its siblings" ;;
      esac
    done
    OIFS=$IFS; IFS=,
    for r in ${DISPATCH_REPOS:-}; do
      [ -n "$WS" ] || WS=$ROOT/_work/$SLOT/$r
      [ -e "$ROOT/_work/$SLOT/$r/.git" ] || REASON="no workspace for $r under $ROOT/_work/$SLOT — prep.sh never made one"
    done
    IFS=$OIFS
    case "$N" in
      0) REASON="no workspace under $ROOT/_work/$SLOT — prep.sh never made one" ;;
      1) [ -n "$WS" ] || WS=${WSL# } ;;
      *) [ -n "$WS" ] || REASON="$N candidate workspaces under $ROOT/_work/$SLOT and no DISPATCH_REPOS naming where to start — ambiguous" ;;
    esac
    # The staging guard is part of the workspace, so a missing one refuses the slot too —
    # otherwise the enforcement below would fail open exactly the way this cd did.
    SHIMBIN=$ROOT/_dispatch/bin
    if [ -z "$REASON" ] && [ ! -x "$SHIMBIN/git" ]; then
      REASON="no staging guard at $SHIMBIN/git — prep.sh declares it; re-run prep for this slot"
    fi
    [ -n "$REASON" ] || cd "$WS" || REASON="cannot enter $WS"
    if [ -n "$REASON" ]; then
      echo
      echo "################################################################"
      echo "##  NOT ISOLATED — claude $SLOT NOT FIRED"
      echo "##  $REASON"
      echo "##  Two agents in one tree wipe each other's edits and commit"
      echo "##  each other's files (#633). Nothing was spent. Run prep.sh"
      echo "##  for this slot, then re-fire."
      echo "################################################################"
      echo "=== $ENGINE $SLOT END rc=91 NOT_ISOLATED $(date -u +%FT%TZ)"
      exit 91
    fi
    PATH=$SHIMBIN:$PATH
    export PATH
    # #717: start each workspace from what is SHIPPED. prep.sh adds the worktree at the shared
    # checkout's LOCAL main, which is exactly as stale as that checkout — measured 2026-10-01: 8
    # commits behind origin, its pull refused by siblings' dirty files. An agent building on that
    # base re-ships the old content of every file it touches: the stale-base revert of #658.
    # Moved ONLY when the workspace is clean and the move is a fast-forward, so a re-fired slot
    # never loses work. A failed fetch is logged, not fatal — the agent is still isolated.
    for w in $WSL; do
      B="not refreshed"
      if [ -z "$(git -C "$w" status --porcelain 2>/dev/null)" ] \
         && git -C "$w" fetch -q origin main 2>/dev/null \
         && git -C "$w" merge-base --is-ancestor HEAD origin/main 2>/dev/null \
         && git -C "$w" checkout -q --detach origin/main 2>/dev/null; then
        B="origin/main"
      fi
      echo "--- workspace $w at $(git -C "$w" rev-parse --short HEAD 2>/dev/null) ($B)"
    done
    # #510 (a): PRE-FLIGHT the credential before spending the slot. 2026-09-24 the OAuth login
    # had expired and seven agents each died in 9 seconds with rc=1 and a ~190-byte log; it was
    # seen only because Diego read the logs by hand. One tiny haiku turn with no MCP servers
    # (measured 5s, prints "OK") proves the SAME credential the real run will use. Anything
    # else — non-zero rc, or no OK (which covers the rc=0 session-limit line) — refuses to fire,
    # loudly, with the probe's own words in the banner ("Failed to authenticate" shows up there).
    PF=$(dirname "$LOG")/dispatch-$SLOT.preflight
    printf '%s' "Reply with the single word OK." \
      | C3_BEACON_CHILD=1 claude -p --model haiku --max-turns 1 --strict-mcp-config > "$PF" 2>&1
    PRC=$?
    if [ "$PRC" -ne 0 ] || ! grep -qw OK "$PF"; then
      echo
      echo "################################################################"
      echo "##  AUTH PRE-FLIGHT FAILED — claude $SLOT NOT FIRED (probe rc=$PRC)"
      echo "##  Probe said: $(head -c 300 "$PF" | tr '\n' ' ')"
      echo "##  Every slot fired now would die the same way. Re-login"
      echo "##  (my-ai_claude-api /auth/login) or wait for the reset, re-fire."
      echo "################################################################"
      echo "=== $ENGINE $SLOT END rc=90 AUTH_PREFLIGHT_FAILED $(date -u +%FT%TZ)"
      exit 90
    fi
    # The prompt goes on STDIN, not as a positional argument. `--add-dir` is VARIADIC, so a
    # trailing positional is parsed as one more directory and claude then dies with
    # "Input must be provided either through stdin or as a prompt argument" — measured on the
    # first #508 smoke test (slot 497, rc=1 in 2 seconds). stdin has no such ambiguity.
    #
    # #633: the workspace and the staging rules travel WITH every dispatch, from here, once.
    # They are NOT per-brief prose: prose is not enforcement, a hand-written brief names its
    # repo by the SHARED path (~/git/<repo>), and an agent that reads only that walks straight
    # back out of the worktree it was just placed in. The refusals themselves are enforced by
    # the git front-end prep.sh declares; this tells the agent why, so it does not thrash.
    # #717: the run must END WITH A REPORT, and an agent that stops without one is resumed in
    # the SAME session. On 2026-10-01 about eight agents ended their one-shot turn with "waiting
    # on the background poll, will report when it finishes" while CI was still running; nothing
    # ever finished it, so their verdicts and analysis were lost. The guard below (rc=88) only
    # NAMED that. Now the slot's contract is a file: $REPORT, whose last line reads exactly
    # 'STATUS: FINAL', written after the pre-flight (so a previous fire's report cannot pass).
    # Missing it, the session is resumed by id with a fixed nudge, at most $ROUNDS times. The
    # session id is minted here, not discovered with --continue: --continue picks the most
    # recent session for the directory, and a re-fired slot shares its directory with the last.
    SID=$(cat /proc/sys/kernel/random/uuid)
    REPORT=$(dirname "$LOG")/report-$SLOT.md
    ROUNDS=${DISPATCH_RESUME_ROUNDS:-3}
    final_report() { [ "$REPORT" -nt "$PF" ] && grep -v '^[[:space:]]*$' "$REPORT" | tail -n 1 | grep -qx 'STATUS: FINAL'; }
    ALSO=
    for w in $WSL; do [ "$w" = "$WS" ] || ALSO="$ALSO $w"; done
    [ -z "$ALSO" ] || ALSO=" This slot also has its own worktrees of the other repos it was given:$ALSO — for those repos, ~/git/<repo> means $ROOT/_work/$SLOT/<repo>."
    REPORTRULE="When your work is completely finished — every CI verdict in hand, not pending — write your final report to $REPORT and make its LAST line read exactly 'STATUS: FINAL'. claude -p is one-shot: nothing wakes you later and no background watcher reports for you, so poll CI inline in the foreground until it concludes. If you stop without that report, this same session is resumed (at most $ROUNDS times) and told to finish."
    NUDGE="You ended your turn without the final report: $REPORT does not exist or its last line is not 'STATUS: FINAL'. Your CI is still running — nothing will wake you. Poll it inline, in the foreground, to a verdict now; then write the final report and end it with the line 'STATUS: FINAL'."
    engine() { # engine <claude session args...>  (prompt on stdin) — the one shape every round uses
      claude -p "$@" --model "$MODEL" --effort high --permission-mode bypassPermissions \
        --add-dir "$ROOT"
    }
    printf '%s' "Your workspace is $WS — do ALL of your work there. It is this slot's own git worktree of the repo your brief names, so any path in the brief of the form ~/git/<repo>, or the bare repo name, means THIS directory.$ALSO $ROOT/<repo> is the SHARED tree that other agents are editing right now: read it if you must, never edit or commit in it. Stage by explicit path only, 'git add -- <paths>'; 'git add -A', 'git add .' and 'git commit -a' are refused outright, because that is how one agent's in-progress files ended up inside a sibling's commit. Never touch a file that appears in 'git status' unless you authored it. $REPORTRULE Now read $PROMPT in full and carry out exactly what it specifies. That file is your complete instruction set." \
      | engine --session-id "$SID" > "$OUT" 2>&1
    RC=$?
    cat "$OUT"
    ROUND=$OUT; I=0
    while :; do
      SZ=$(wc -c < "$ROUND")
      if [ "$SZ" -lt 400 ] && grep -qiE 'limit reached|usage limit|session limit' "$ROUND"; then
        echo
        echo "################################################################"
        echo "##  SESSION LIMIT — claude $SLOT stopped in round $I (rc=$RC, ${SZ} bytes)"
        echo "##  Nothing above is a finished answer. Re-fire this slot after the reset."
        echo "################################################################"
        echo "=== $ENGINE $SLOT END rc=87 SESSION_LIMIT $(date -u +%FT%TZ)"
        exit 87
      fi
      final_report && break
      [ "$I" -lt "$ROUNDS" ] || break
      I=$((I + 1)); ROUND=$OUT.resume$I
      echo
      echo "--- #717 resume $I/$ROUNDS session=$SID: no 'STATUS: FINAL' report at $REPORT (rc=$RC)"
      printf '%s' "$NUDGE" | engine --resume "$SID" > "$ROUND" 2>&1
      RC=$?
      cat "$ROUND"
    done
    # #510: a FOURTH fail-open, and the quietest yet. Slot 498's ENTIRE run was 94 bytes:
    #   "I'll pause here and wait for the CI polling task to complete or the scheduled wakeup
    #    to fire."
    # `claude -p` is ONE-SHOT. There is no next turn, no wakeup, no background task that keeps
    # running. The agent committed, pushed, then ended its turn expecting to be re-invoked — and
    # exited rc=0 having never watched the CI it had just turned RED.
    #
    # The rc=87 guard above cannot catch this: it requires a "limit" string and this output has
    # none. Size cannot catch it either — for claude an EMPTY log is HEALTHY (see the header),
    # so a size threshold reads exactly backwards. So match the SHAPE: the run's LAST WORDS are
    # a promise to continue later. A run that actually finished ends with its report.
    #
    # Both greps must hit, which makes the test order-independent ("wait for the wakeup" and
    # "the wakeup will fire, so I'll pause") without matching a report that merely says "wait".
    # WIDENED after slot 500 walked straight through the first version of this guard. Its whole
    # 175-byte run was:
    #   "I'll wait for the background `gh run watch` task to notify me when the CI run finishes."
    # The literal alternate `background task` did not match, because the qualifier and its noun
    # are separated by the command name. Twenty-one minutes, rc=0, nothing done. So the qualifier
    # and the noun are matched with a gap between them, and "notify me" — the other half of the
    # same false belief, that something will call back — is matched in its own right.
    # Applied to the LAST round only, and only when no final report came of the resumes.
    #
    # WIDENED AGAIN after #562's first run walked through this guard too. It ended:
    #   "CI is still running on 56f57e334. The poller will wake me ..."
    # No "pause"/"wait" and no "wakeup"/"polling" — the promise is "wakes me" and the mechanism
    # is a "poller". Same false belief, third spelling. "wakes? me" and "poller" now count on their
    # own side of the pair; a report that merely mentions a poller still needs a promise beside it.
    if ! final_report; then
      TAIL=$(tail -c 400 "$ROUND" 2>/dev/null | tr '\n' ' ')
      if echo "$TAIL" | grep -qiE '(pause|wait|stand(s|ing)? by|check back|will continue|wakes? me)' \
         && echo "$TAIL" | grep -qiE 'wakeup|wake-up|wakes? me|poller|re-invok|next turn|resumed later|notif(y|ies) me|(background|polling|scheduled|async)[^.]{0,40}(task|job|run|watch)'; then
        echo
        echo "################################################################"
        echo "##  ENDED AWAITING A WAKEUP THAT NEVER FIRES — claude $SLOT (rc=$RC, ${SZ} bytes)"
        echo "##  \`claude -p\` is one-shot: there is no next turn. This agent"
        echo "##  stopped mid-task expecting to be resumed, and $I resume(s)"
        echo "##  did not get a final report out of it. NOT finished. Re-fire."
        echo "##  Last words: $(echo "$TAIL" | tail -c 160)"
        echo "################################################################"
        echo "=== $ENGINE $SLOT END rc=88 AWAITED_WAKEUP $(date -u +%FT%TZ)"
        exit 88
      fi
      echo
      echo "################################################################"
      echo "##  NO FINAL REPORT — claude $SLOT (rc=$RC, $I resume(s))"
      echo "##  $REPORT is missing or its last line is not 'STATUS: FINAL'."
      echo "##  Whatever is above is not a declared result. Read it, re-fire."
      echo "################################################################"
      echo "=== $ENGINE $SLOT END rc=92 NO_FINAL_REPORT $(date -u +%FT%TZ)"
      exit 92
    fi
    # $OUT is deliberately KEPT. It is the engine's own output with none of this script's
    # banners around it, and it is the only copy that survives if the outer log is truncated.
    ;;
  *)
    echo "unknown engine: $ENGINE" >&2
    exit 64
    ;;
esac

# #455: the caller is supposed to redirect our stdout INTO $LOG, but every fire script
# passes .log as $4 while redirecting to .outer — so this grep read a file nothing ever
# created, 2>/dev/null ate the error, and rc was silently 0 on a turn-exhausted run.
# Scan the file fd 1 REALLY points at. MUST be /proc/$$/fd/1, never /proc/self: inside a
# command substitution `self` is the SUBSHELL, whose fd 1 is the substitution pipe, so the
# lookup silently returns a pipe: path and falls back to the broken $LOG. Proven 2026-09-18.
SCAN=$(readlink /proc/$$/fd/1 2>/dev/null)
[ -f "$SCAN" ] || SCAN=$LOG
MARKERS='Iteration budget exhausted|Reached maximum iterations|reached the maximum number of actions'
if grep -qiE "$MARKERS" "$SCAN" 2>/dev/null; then
  echo
  echo "################################################################"
  echo "##  MAX TURNS EXHAUSTED — $ENGINE $SLOT DID NOT FINISH"
  echo "##  The answer above is PARTIAL. Do not read it as delivered."
  echo "##  Raise the cap (hermes: agent.max_turns in config.yaml,"
  echo "##  goose: GOOSE_MAX_TURNS) or split the task, then re-run."
  echo "################################################################"
  grep -ihE "$MARKERS" "$LOG" | tail -3
  echo "=== $ENGINE $SLOT END rc=86 MAX_TURNS_EXHAUSTED $(date -u +%FT%TZ)"
  exit 86
fi

echo "=== $ENGINE $SLOT END rc=$RC $(date -u +%FT%TZ)"
exit "$RC"
