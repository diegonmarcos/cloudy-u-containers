#!/bin/sh
# #2166: Gitea compacts its repositories itself, monthly, never pruning anything newer than two weeks. Guards the declaration in compose.nix.
set -u
F="$(cd "$(dirname "$0")" && pwd)/compose.nix"; pass=0; fail=0
ck() { if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "  ok   $1"; else fail=$((fail+1)); echo "  FAIL $1 (want '$3', got '$2')"; fi; }
chk() { # <file>: prints violated rules
  grep -q 'GITEA__cron_0X2E_git_gc_repos__ENABLED *= *"true"' "$1" || echo NOT_ENABLED
  grep -q 'GITEA__cron_0X2E_git_gc_repos__SCHEDULE *= *"0 30 3 1 \* \*"' "$1" || echo NOT_MONTHLY
  grep -q 'GITEA__cron_0X2E_git_gc_repos__RUN_AT_START *= *"false"' "$1" || echo RUNS_AT_START
  grep -q 'GITEA__git__GC_ARGS *= *"--prune=2.weeks.ago"' "$1" || echo NO_GRACE
}
ck "monthly gc declared, 2-week prune grace, not at start" "$(chk "$F")" ""
T=$(mktemp); trap 'rm -f "$T"' EXIT
sed 's/__ENABLED  *= "true"/__ENABLED = "false"/' "$F" > "$T"; ck "mutation: disabled is caught" "$(chk "$T" | grep -c NOT_ENABLED)" 1
sed 's/"0 30 3 1 \* \*"/"0 30 3 * * *"/' "$F" > "$T"; ck "mutation: daily instead of monthly is caught" "$(chk "$T" | grep -c NOT_MONTHLY)" 1
sed 's/RUN_AT_START  *= "false"/RUN_AT_START = "true"/' "$F" > "$T"; ck "mutation: run at start is caught" "$(chk "$T" | grep -c RUNS_AT_START)" 1
sed 's/--prune=2.weeks.ago/--prune=now/' "$F" > "$T"; ck "mutation: prune now is caught" "$(chk "$T" | grep -c NO_GRACE)" 1
echo "git-gc-cron: passed $pass, failed $fail"; [ "$fail" -eq 0 ]
