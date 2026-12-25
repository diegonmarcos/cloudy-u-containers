#!/bin/sh
# alert-state.sh — shared de-duplication and resolve messages for the Dagu alert senders (#2117).
# Source it from a DAG step (NTFY_URL must be set), then:
#   alert_fire  <key> <topic> <priority> <title> <body> [tags]
#       Posts when the alert is new, when its priority rose, or once per ALERT_REMIND_SECONDS
#       (default 86400, a daily reminder) while it stays open; any other repeat is only counted
#       and the count is carried on the next post. Prints what it did.
#   alert_clear <key> <topic> <title> <body>
#       If the alert was open: posts one "resolved" message (priority 2) and forgets it. A recovery is not an error:
#       it goes to the info channel (ALERT_INFO_TOPIC, default alert_resolve) tagged from-<topic>, so the Cloud Chat
#       router still closes the original error post in <topic>'s channel.
#   alert_open  <key>   -> exit 0 when the alert is open (used for "2 runs in a row" escalation)
# State (one file per key): $ALERT_STATE_DIR/<key> = "<first_epoch> <last_post_epoch> <priority> <repeats>"
# A failed publish leaves the state untouched, so the next run tries again (never silent).
ALERT_STATE_DIR="${ALERT_STATE_DIR:-/var/lib/dagu/data/alert-state}"
ALERT_REMIND_SECONDS="${ALERT_REMIND_SECONDS:-86400}"

_alert_key() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }
_alert_when() { date -u -d "@$1" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || echo "epoch $1"; }
_alert_post() {  # topic title priority tags body
  curl -sf -m 10 -X POST "$NTFY_URL/$1" -H "Title: $2" -H "Priority: $3" -H "Tags: $4" -d "$5" >/dev/null 2>&1
}

alert_open() { [ -f "$ALERT_STATE_DIR/$(_alert_key "$1")" ]; }

alert_fire() {
  _af_f="$ALERT_STATE_DIR/$(_alert_key "$1")"; _af_t="$2"; _af_p="$3"; _af_ti="$4"; _af_b="$5"; _af_tg="${6:-warning}"
  mkdir -p "$ALERT_STATE_DIR" 2>/dev/null || true
  _af_now=$(date +%s)
  _af_first=$_af_now; _af_rep=0
  if [ -f "$_af_f" ]; then
    read -r _af_first _af_last _af_pp _af_rep < "$_af_f" || true
    if [ "$_af_p" -le "${_af_pp:-0}" ] && [ $((_af_now - ${_af_last:-0})) -lt "$ALERT_REMIND_SECONDS" ]; then
      echo "$_af_first $_af_last $_af_pp $((${_af_rep:-0} + 1))" > "$_af_f"
      echo "alert $1: still open since $(_alert_when "$_af_first"), repeat $((${_af_rep:-0} + 1)) not re-posted"
      return 0
    fi
    _af_b="$_af_b

(open since $(_alert_when "$_af_first"); ${_af_rep:-0} repeat(s) since the last post)"
  fi
  if _alert_post "$_af_t" "$_af_ti" "$_af_p" "$_af_tg" "$_af_b"; then
    echo "$_af_first $_af_now $_af_p 0" > "$_af_f"
    echo "alert $1: posted to $_af_t priority $_af_p"
  else
    echo "alert $1: publish to $_af_t FAILED, will retry next run"
  fi
}

alert_clear() {
  _ac_f="$ALERT_STATE_DIR/$(_alert_key "$1")"
  [ -f "$_ac_f" ] || return 0
  read -r _ac_first _ac_last _ac_pp _ac_rep < "$_ac_f" || true
  if _alert_post "${ALERT_INFO_TOPIC:-alert_resolve}" "$3" 2 "white_check_mark,from-$2" "$4

(alert open since $(_alert_when "${_ac_first:-0}"); resolved $(_alert_when "$(date +%s)"))"; then
    rm -f "$_ac_f"
    echo "alert $1: resolved, posted to $2"
  else
    echo "alert $1: resolve publish to $2 FAILED, will retry next run"
  fi
}
