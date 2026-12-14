#!/bin/sh
# auth-journal.sh — SSH and sudo evidence from the systemd journal, run ON a VM (#2115).
# Fed over ssh by security_ssh-audit and security_auth-events: `ssh vm sh -s -- -24h < auth-journal.sh`.
# The fleet VMs are journald-only: /var/log/auth.log does not exist on oci-mail or gcp-proxy,
# so the old grep counted 0 for everything and nobody could tell 0 from blind.
# sshd logs as _COMM=sshd (OpenSSH < 9.8, Ubuntu 24.04) or _COMM=sshd-session (>= 9.8, Fedora 42).
# Output: KEY=VALUE lines. BLIND=<reason> means the journal could not be read; callers must
# report that as "collector blind", never as 0.
SINCE="${1:--24h}"
J="journalctl"
if sudo -n true 2>/dev/null; then J="sudo -n journalctl"; fi
# Readability probe: PID 1 always logs to the system journal; no line = not readable.
if [ -z "$($J -q -n 1 _PID=1 -o cat 2>/dev/null)" ]; then
  echo "BLIND=system journal not readable by $(id -un) (no sudo -n, not in adm/systemd-journal)"
  exit 0
fi
SSHD=$($J --since "$SINCE" -q -o cat _COMM=sshd _COMM=sshd-session 2>/dev/null)
SUDO=$($J --since "$SINCE" -q -o cat _COMM=sudo 2>/dev/null)
FAILRE='^(Failed (password|publickey|keyboard-interactive/pam|none) for|Invalid user |Connection closed by invalid user|Disconnected from invalid user)'
cnt() { printf '%s\n' "$1" | grep -cE "$2" || true; }
echo "ACCEPTED=$(cnt "$SSHD" '^Accepted ')"
echo "FAILED=$(cnt "$SSHD" "$FAILRE")"
echo "ROOT=$(cnt "$SSHD" '^Accepted [a-z/-]+ for root ')"
echo "SUDO=$(cnt "$SUDO" 'COMMAND=')"
echo "SUDO_FAIL=$(cnt "$SUDO" '(authentication failure|incorrect password attempt|NOT in sudoers)')"
echo "TOP_FAILED=$(printf '%s\n' "$SSHD" | grep -E "$FAILRE" | grep -oE 'from [0-9a-fA-F.:]+' | cut -d' ' -f2 | sort | uniq -c | sort -rn | head -3 | awk '{printf "%s(%s) ", $2, $1}')"
echo "TOP_ACCEPTED=$(printf '%s\n' "$SSHD" | awk '/^Accepted /{print $4 "@" $6}' | sort | uniq -c | sort -rn | head -3 | awk '{printf "%s(%s) ", $2, $1}')"
printf '%s\n' "$SSHD" | grep -E '^Accepted ' | tail -3 | sed 's/^/RECENT=/'
