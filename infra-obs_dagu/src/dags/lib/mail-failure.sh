#!/bin/sh
# mail-failure.sh — #2258 the Dagu failure mail, sent RFC-correct from the failure handler.
#
# Why not Dagu's own mailer: Dagu 2.5.0 writes the base64 body and every attached log as ONE unwrapped line
# (RFC 2045 says 76). maddy refuses any line over 4000 ("smtp: too long a line in input stream"), so every native
# failure mail was lost, and raising maddy's limit would only push the >998-octet lines to the next hop (and break
# DKIM if it rewraps). Decision: deliver from here. Dagu 2.31.1 wraps (#2259), but its mailer still tries SASL LOGIN
# first and cannot fall back to PLAIN (#2269), so this stays and base.yaml has no smtp and no error_mail block.
#
# Same intent as Dagu's error_mail: only for a DAG that opts in with `mail_on: failure: true`, from
# no-reply@ to me@, subject "[Dagu FAIL] <dag> (<status>)", the run's log files attached.
# Transport: maddy's mesh-only submission listener :587, STARTTLS required, certificate verified by name, AUTH PLAIN
# as no-reply@. The password comes from the env ($MADDY_NOREPLY_PASSWORD, base.yaml secrets) and reaches curl on
# stdin (-K -), never argv. Every body part is base64 wrapped at 76. Exit non-zero on any send failure, so the handler
# shows failed in Dagu; ntfy (ci_dagu, called first in the handler) stays the independent channel.
# Guard: src/dags/test_mail-failure.py.
set -eu

SMTP_URL=${MAIL_FAILURE_SMTP_URL:-smtp://maddy.mesh.diegonmarcos.com:587}
FROM=no-reply@diegonmarcos.com
TO=me@diegonmarcos.com
PREFIX="[Dagu FAIL]"
NO_UNSUBSCRIBE_URL=https://diegonmarcos.com/?fleet-mail=stays-subscribed
CURL=${MAIL_FAILURE_CURL:-/usr/bin/curl}
DAGS_DIR=${DAGU_DAGS_DIR:-/var/lib/dagu/dags}
# Attachments above this total are cut, with a note in the body: a runaway log must not make the alert undeliverable
# (maddy max_message_size is 32 MiB; base64 adds a third).
MAX_ATTACH_BYTES=${MAIL_FAILURE_MAX_ATTACH_BYTES:-16777216}

# One printable-ASCII line: no CR/LF (header injection), other bytes as '?'. sed, not `tr -c '[:print:]'`: busybox's tr
# mangles ordinary letters with that class (seen live: "probe" became "pr???").
clean() { printf '%s' "$1" | tr -d '\r\n' | sed 's/[^ -~]/?/g'; }
name=$(clean "${DAG_NAME:-unknown}")
run=$(clean "${DAG_RUN_ID:-unknown}")
status=$(clean "${DAG_RUN_STATUS:-failed}")
log=${DAG_RUN_LOG_FILE:-}

# Opt-in, as Dagu's mail_on: the DAG file's top-level mail_on block must say failure: true. A DAG whose file is not
# found (a run started from another path) is mailed: an unknown opt-in never silences an alert.
dag_file="$DAGS_DIR/${DAG_NAME:-}.yaml"
if [ -n "${DAG_NAME:-}" ] && [ -f "$dag_file" ]; then
    if ! awk 'BEGIN{m=0;ok=0} /^mail_on:/{m=1;next} m&&/^[^ \t#]/{m=0} m&&/^[ \t]+failure:[ \t]*true([ \t]|#|$)/{ok=1} END{exit !ok}' "$dag_file"; then
        echo "mail-failure: $name does not opt in (mail_on.failure), no mail"
        exit 0
    fi
fi

if [ -z "${MADDY_NOREPLY_PASSWORD:-}" ]; then
    echo "mail-failure: MADDY_NOREPLY_PASSWORD is not set (base.yaml secrets); mail NOT sent for $name" >&2
    exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM
msg="$tmp/msg.eml"
boundary="dagu-fail-$(date +%s)-$$"
host=$(hostname 2>/dev/null || echo dagu)

files=""
if [ -n "$log" ] && [ -d "$(dirname "$log")" ]; then
    # Depth 2: the run's own log is in the run directory, each step's .out/.err one level below (run_<time>_<attempt>/).
    files=$(find "$(dirname "$log")" -maxdepth 2 -type f | sort)
fi

{
    printf 'From: %s\nTo: %s\nSubject: %s %s (%s)\n' "$FROM" "$TO" "$PREFIX" "$name" "$status"
    printf 'Date: %s\nMessage-ID: <%s.%s@diegonmarcos.com>\nMIME-Version: 1.0\n' "$(date -R)" "$run" "$boundary"
    # #2315 me@ is reached through OCI Email Delivery, which puts its own one-click unsubscribe on a mail that carries no
    # HTTPS one, and one tap then suppresses me@ for the whole tenancy. OCI leaves a sender's own HTTPS header alone
    # (docs: Email Delivery, List-Unsubscribe) and records nothing for it. This target accepts no unsubscribe.
    printf 'List-Unsubscribe: <%s>\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\n' "$NO_UNSUBSCRIBE_URL"
    printf 'Content-Type: multipart/mixed; boundary="%s"\n\n' "$boundary"
    printf '%s\nContent-Type: text/plain; charset=UTF-8\nContent-Transfer-Encoding: base64\n\n' "--$boundary"
    {
        printf 'DAG: %s\nRun: %s\nStatus: %s\nHost: %s\n' "$name" "$run" "$status" "$(clean "$host")"
        printf 'Log: %s\n' "$(clean "${log:-none}")"
        printf '\nAttached: the log files of this run.\n'
    } > "$tmp/body.txt"
    total=0
    attach=""
    for f in $files; do
        sz=$(wc -c < "$f")
        if [ $((total + sz)) -gt "$MAX_ATTACH_BYTES" ]; then
            printf 'Not attached (over %s bytes in total): %s (%s bytes)\n' "$MAX_ATTACH_BYTES" "$(clean "$f")" "$sz" >> "$tmp/body.txt"
            continue
        fi
        total=$((total + sz))
        attach="$attach $f"
    done
    base64 -w 76 < "$tmp/body.txt"
    for f in $attach; do
        printf '\n--%s\nContent-Type: text/plain; charset=UTF-8\nContent-Transfer-Encoding: base64\n' "$boundary"
        printf 'Content-Disposition: attachment; filename="%s"\n\n' "$(clean "$(basename "$f")" | tr -d '"')"
        base64 -w 76 < "$f"
    done
    printf '\n--%s--\n' "$boundary"
} > "$msg"

# curl config on stdin: the credential never appears in argv / ps / docker top. Escape \ and " for the config syntax.
esc_pass=$(printf '%s' "$MADDY_NOREPLY_PASSWORD" | sed 's/\\/\\\\/g; s/"/\\"/g')
if printf 'user = "%s:%s"\n' "$FROM" "$esc_pass" | "$CURL" --silent --show-error --fail --max-time 60 \
        --ssl-reqd --login-options AUTH=PLAIN --crlf \
        --url "$SMTP_URL" --mail-from "$FROM" --mail-rcpt "$TO" --upload-file "$msg" -K -; then
    echo "mail-failure: sent $PREFIX $name ($status) to $TO"
else
    rc=$?
    echo "mail-failure: send FAILED (curl exit $rc) for $name" >&2
    exit "$rc"
fi
